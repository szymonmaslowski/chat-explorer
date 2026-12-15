import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { attachFakeSession, clickQuotedText, detachFakeSession, shimId, test } from './helpers';

// A chat whose answer has a chip in its first paragraph, under a comment that covers it, and a
// link to the first message of the chat with the author's own words.
async function chatWithChip(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Link things for me' } })
  ).json();
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const forkId: string = snapshot.forks[0].id;
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  await request.post(`/api/explorations/${explorationId}/notes`, {
    data: { groupId: group.id, topic: 'Chip note', description: `See ${forkId} for more.` },
  });
  const first = `The fork is ${forkId}`;
  await attachFakeSession(request, explorationId);
  const feedback = await (
    await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
      data: { shimId, waitMs: 1_000 },
    })
  ).json();
  const [{ forkId: answeringForkId, userMessages }] = feedback.forks;
  const firstMessageId: string = userMessages[0].id;
  await request.post(`/api/internal/forks/${answeringForkId}/messages`, {
    data: {
      shimId,
      inReplyTo: firstMessageId,
      content: `${first} and nothing else.\n\n[the question](/e/${explorationId}/f/${forkId}#m-${firstMessageId}) is above.`,
    },
  });
  await detachFakeSession(request);
  const answer = (
    await (await request.get(`/api/explorations/${explorationId}`)).json()
  ).messages.at(-1);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: answer.id,
      viewForkId: answer.forkId,
      quote: first,
      startOffset: 0,
      endOffset: first.length,
      body: `About this fork. Compare with ${forkId}.`,
    },
  });
  return { explorationId: explorationId as string, forkId, firstMessageId };
}

const content = (page: Page) => page.locator('.message.assistant .content');

test('a click on a chip goes nowhere, and shows the section’s buttons and comments, and a button under the chip', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, firstMessageId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  const chip = content(page).locator('a.ref-chip').first();
  await expect(chip).toBeVisible();
  const url = page.url();
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));

  await chip.click();
  // Nothing opened: the same page, with no reload.
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
  // The click was a click on the section too: its buttons and the comment attached to it show.
  const buttons = page.locator('.selection-actions');
  await expect(buttons.getByRole('button', { name: 'Copy this block' })).toBeVisible();
  await expect(buttons.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
  await expect(page.locator('.comment-card', { hasText: 'About this fork.' })).toBeVisible();
  // The chip's own button is not one of them: it floats right under the chip.
  await expect(buttons.getByRole('button', { name: /^Open/ })).toHaveCount(0);
  const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
  await expect(open).toBeVisible();
  await expect(chip).toHaveClass(/ref-armed/);
  const [chipBox, openBox] = [(await chip.boundingBox())!, (await open.boundingBox())!];
  expect(openBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height);
  expect(openBox.y).toBeLessThan(chipBox.y + chipBox.height + 24);
  expect(openBox.x).toBeGreaterThanOrEqual(chipBox.x - 1);

  // Only that button goes there.
  await open.click();
  await expect(page).toHaveURL(`/e/${explorationId}`);
  await expect(buttons).toHaveCount(0);
  await expect(open).toHaveCount(0);
  expect(firstMessageId).not.toBe('');
});

test('the button of an armed chip goes when the chip is clicked again, or another block is', async ({
  page,
  request,
}) => {
  const { explorationId, forkId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  const chip = content(page).locator('a.ref-chip').first();
  const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });

  await chip.click();
  await expect(open).toBeVisible();
  await chip.click();
  await expect(open).toHaveCount(0);
  await expect(chip).not.toHaveClass(/ref-armed/);

  await chip.click();
  await expect(open).toBeVisible();
  await content(page).getByText('is above.').click();
  await expect(open).toHaveCount(0);
});

test('a worded chip opens the message it links to, from its button', async ({ page, request }) => {
  const { explorationId, firstMessageId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  const worded = content(page).locator('a.ref-worded');
  await worded.click();
  await expect(page).toHaveURL(`/e/${explorationId}`);
  await page.getByRole('button', { name: /^Open fork_/ }).click();
  await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
});

test('from the keyboard: Enter on a chip shows its button with focus, Escape closes it', async ({
  page,
  request,
}) => {
  const { explorationId, forkId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  const chip = content(page).locator('a.ref-chip').first();
  const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
  const url = page.url();

  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(open).toBeFocused();
  expect(page.url()).toBe(url);
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await expect(chip).toBeFocused();

  await chip.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/e/${explorationId}`);
  await expect(open).toHaveCount(0);
});

test('in a note, a click on a chip opens the note and shows the buttons of its block, and the chip’s button under the chip', async ({
  page,
  request,
}) => {
  const { explorationId, forkId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}/notes`);
  const chip = page.locator('.note .description a.ref-chip').first();
  await expect(chip).toBeVisible();
  await chip.locator('.ref-id').click();
  await expect(page).toHaveURL(`/e/${explorationId}/notes`);
  const buttons = page.locator('.block-actions');
  await expect(buttons.getByRole('button', { name: 'Copy as a quote' })).toBeVisible();
  await expect(buttons.getByRole('button', { name: /^Open/ })).toHaveCount(0);
  const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
  await expect(open).toBeVisible();
  const [chipBox, openBox] = [(await chip.boundingBox())!, (await open.boundingBox())!];
  expect(openBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height);
  await open.click();
  await expect(page).toHaveURL(`/e/${explorationId}`);
});

test('in a comment, a click on a chip shows only its button, floating, and no section buttons', async ({
  page,
  request,
}) => {
  const { explorationId, forkId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  // Open the comment's card by tapping its text, then click the chip in the card's text.
  await clickQuotedText(page, 'The fork is');
  const card = page.locator('.comment-card', { hasText: 'Compare with' });
  const chip = card.locator('a.ref-chip');
  await expect(chip).toBeVisible();
  // The tap picked the block too: let it go, so a bar showing later can only come from the chip.
  await clickQuotedText(page, 'The fork is');
  await expect(page.locator('.selection-actions')).toHaveCount(0);
  await expect(card).toBeVisible();
  const url = page.url();
  const before = (await card.boundingBox())!;
  await chip.locator('.ref-id').click();
  expect(page.url()).toBe(url);
  const go = page.locator('.ref-go');
  await expect(go).toBeVisible();
  await expect(go).toHaveAccessibleName(new RegExp(`^Open ${forkId}`));
  // A comment has no sections: no bar of block buttons, and the card is as large as before.
  await expect(page.locator('.selection-actions')).toHaveCount(0);
  expect((await card.boundingBox())!.height).toBe(before.height);
  const [chipBox, goBox] = [(await chip.boundingBox())!, (await go.boundingBox())!];
  expect(goBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height);
  await page.keyboard.press('Escape');
  await expect(go).toHaveCount(0);
});

test('Ctrl+click on a chip is left to the browser: it opens in a new tab and arms nothing', async ({
  page,
  request,
  context,
}) => {
  const { explorationId } = await chatWithChip(request);
  await page.goto(`/e/${explorationId}`);
  const chip = content(page).locator('a.ref-chip').first();
  const opened = context.waitForEvent('page');
  await chip.locator('.ref-id').click({ modifiers: ['Control'] });
  const tab = await opened;
  await tab.waitForLoadState();
  expect(new URL(tab.url()).pathname).toBe(`/e/${explorationId}`);
  await expect(page.getByRole('button', { name: /^Open fork_/ })).toHaveCount(0);
  await expect(chip).not.toHaveClass(/ref-armed/);
});
