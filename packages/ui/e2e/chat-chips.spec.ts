import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

const otherTitle = 'Caching plans';

// Two chats: the answer in the first names the second, titled, by id, by a pasted address with a
// made-up domain and by a link with words, and leaves chats the page does not know as written.
async function chatNamingAnother(request: APIRequestContext) {
  const other = await (
    await request.post('/api/explorations', { data: { message: 'The other chat' } })
  ).json();
  const otherChatId: string = other.explorationId;
  await attachFakeSession(request, otherChatId);
  await request.patch(`/api/internal/explorations/${otherChatId}`, {
    data: { shimId, title: otherTitle },
  });
  await detachFakeSession(request);

  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Name another chat' } })
  ).json();
  const answer = [
    `The other chat is ${otherChatId}.`,
    `Pasted: https://some-machine.example.net/e/${otherChatId}`,
    `[the caching chat](/e/${otherChatId}) keeps its words.`,
    `Not chips: chat_zzzzzzzzzz, \`${otherChatId}\` and /e/${otherChatId}/map.`,
  ].join('\n\n');
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  return { explorationId: explorationId as string, otherChatId };
}

const answer = (page: Page) => page.locator('.message.assistant .content');

// The chat list sits beside a chat only on a wide screen, so the chat is opened from the list, as
// on a narrower one: the chips name the chats the list showed.
async function openFromList(page: Page, explorationId: string) {
  await page.goto('/');
  await page.locator(`.explorations a.open[href="/e/${explorationId}"]`).click();
  await expect(page).toHaveURL(`/e/${explorationId}`);
}

// The chat list this device stored, as the page reads it when it starts.
const storedChatIds = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const opening = indexedDB.open('chat-explorer');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const reading = opening.result.transaction('lists').objectStore('lists').get('chats');
          reading.onerror = () => reject(reading.error);
          reading.onsuccess = () =>
            resolve(((reading.result ?? []) as { id: string }[]).map((chat) => chat.id));
        };
      }),
  );

test('a chat named by id, by a pasted address or by a link with words becomes a chip with its title', async ({
  page,
  request,
}) => {
  const { explorationId, otherChatId } = await chatNamingAnother(request);
  await openFromList(page, explorationId);
  const chips = answer(page).locator('a.ref-chip');
  await expect(chips).toHaveCount(3);

  const shown = await chips.evaluateAll((all) =>
    all.map((chip) => ({
      id: chip.querySelector('.ref-id')?.textContent,
      title: chip.querySelector('.ref-title')?.textContent,
      href: chip.getAttribute('href'),
    })),
  );
  const chip = { id: otherChatId, title: otherTitle, href: `/e/${otherChatId}` };
  expect(shown).toEqual([chip, chip, chip]);
  const worded = answer(page).locator('a.ref-worded');
  expect(await worded.evaluate((link) => link.firstChild!.textContent)).toBe('the caching chat');
});

test('an unknown chat, a chat id in code and a page below a chat stay as written', async ({
  page,
  request,
}) => {
  const { explorationId, otherChatId } = await chatNamingAnother(request);
  await openFromList(page, explorationId);
  await expect(answer(page).locator('a.ref-chip')).toHaveCount(3);

  const line = answer(page).locator('p', { hasText: 'Not chips' });
  await expect(line.locator('.ref-chip')).toHaveCount(0);
  await expect(line).toHaveText(
    `Not chips: chat_zzzzzzzzzz, ${otherChatId} and /e/${otherChatId}/map.`,
  );
  await expect(line.locator('code')).toHaveText(otherChatId);
});

test('a click on a chat chip opens that chat with no reload', async ({ page, request }) => {
  const { explorationId, otherChatId } = await chatNamingAnother(request);
  await openFromList(page, explorationId);
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));

  await answer(page).locator('a.ref-chip').first().click();

  await expect(page).toHaveURL(`/e/${otherChatId}`);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
});

test('a chat the list showed on this device earlier is a chip after the page loads again', async ({
  page,
  request,
}) => {
  const { explorationId, otherChatId } = await chatNamingAnother(request);
  await page.goto('/');
  await expect.poll(() => storedChatIds(page)).toContain(otherChatId);

  await page.goto(`/e/${explorationId}`);

  await expect(answer(page).locator('a.ref-chip')).toHaveCount(3);
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true });

  test('a touch arms a chat chip with its two buttons, and Open goes to the chat', async ({
    page,
    request,
  }) => {
    const { explorationId, otherChatId } = await chatNamingAnother(request);
    await openFromList(page, explorationId);
    const chip = answer(page).locator('a.ref-chip').first();
    await expect(chip).toBeVisible();
    const url = page.url();

    await chip.locator('.ref-id').tap();

    expect(page.url()).toBe(url);
    await expect(chip).toHaveClass(/ref-armed/);
    await expect(chip.locator('.ref-actions').getByRole('button')).toHaveCount(2);
    await chip.getByRole('button', { name: new RegExp(`^Open ${otherChatId}`) }).tap();
    await expect(page).toHaveURL(`/e/${otherChatId}`);
  });
});
