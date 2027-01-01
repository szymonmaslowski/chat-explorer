import { expect } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  selectAnswer,
  test,
  scrollPageTo,
} from './helpers';

test('bookmarks a selection, lists it in the header and removes it', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  await expect(page.locator('.message.assistant')).toBeVisible();
  // The badge by the fork's name is the way to its bookmarks.
  const headerButton = page
    .locator('.exploration-header .title-group')
    .getByRole('button', { name: /^Bookmarks/ });
  await expect(headerButton).toHaveCount(0);

  await selectAnswer(page);
  await page.getByRole('button', { name: 'Bookmark', exact: true }).click();
  await expect(headerButton).toHaveAccessibleName('Bookmarks (1)');
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('bookmark')?.size ?? 0)).toBe(1);

  await expect(headerButton).toHaveAttribute('aria-expanded', 'false');
  await headerButton.click();
  await expect(headerButton).toHaveAttribute('aria-expanded', 'true');
  const list = page.getByRole('list', { name: 'Bookmarks' });
  await expect(list.getByRole('link')).toHaveText(['Caching']);
  await headerButton.click();
  await expect(list).toHaveCount(0);

  await page.reload();
  await expect(headerButton).toHaveAccessibleName('Bookmarks (1)');

  await selectAnswer(page);
  await page.getByRole('button', { name: 'Remove bookmark' }).click();
  await expect(headerButton).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.message.assistant')).toBeVisible();
  await expect(headerButton).toHaveCount(0);
});

test('keeps the bookmarks list open while the fork changes on another device', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Bookmark', exact: true }).click();
  const headerButton = page.getByRole('button', { name: 'Bookmarks (1)' });
  await headerButton.click();
  const list = page.getByRole('list', { name: 'Bookmarks' });
  await expect(list.getByRole('link')).toHaveText(['Caching']);
  const { forks } = await (await request.get(`/api/explorations/${explorationId}`)).json();

  await request.patch(`/api/forks/${forks[0].id}/coordination`, { data: { coordination: true } });
  // The page gets updates in order, so once it shows the session, it has the fork's change too.
  await attachFakeSession(request, explorationId);
  await expect(page.locator('.status .label')).toHaveText('paused');

  await expect(headerButton).toHaveAttribute('aria-expanded', 'true');
  await expect(list).toBeVisible();
  await detachFakeSession(request);
});

test('counts the bookmarks of each fork on the map', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const answer = snapshot.messages.find(
    (message: { role: string }) => message.role === 'assistant',
  );
  for (const [startOffset, endOffset] of [
    [0, 7],
    [8, 13],
  ]) {
    await request.post(`/api/explorations/${explorationId}/bookmarks`, {
      data: {
        forkId: answer.forkId,
        messageId: answer.id,
        quote: answer.content.slice(startOffset, endOffset),
        startOffset,
        endOffset,
      },
    });
  }
  await page.goto(`/e/${explorationId}/map`);
  await expect(page.locator('.fork-box').getByRole('img', { name: '2 bookmarks' })).toHaveText('2');

  // The board card shows the same: the id, the bookmarks, and the actions button.
  const graphBox = page.locator('.fork-box');
  await expect(graphBox.getByRole('button', { name: 'Fork actions' })).toBeVisible();
  const graphId = await graphBox.locator('.fork-id').innerText();
  await page.getByRole('button', { name: 'Board view' }).click();
  const card = page.locator('.main-row .board-card');
  await expect(card.getByRole('img', { name: '2 bookmarks' })).toHaveText('2');
  await expect(card.locator('.fork-id')).toHaveText(graphId);
  await expect(card.getByRole('button', { name: 'Fork actions' })).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('scrolls to a bookmark far up a long fork', async ({ page, request }) => {
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Start' } })
    ).json();
    await attachFakeSession(request, explorationId);
    await deliverAndAnswer(request, explorationId, 'The bookmarked words are here.');
    const long = Array.from({ length: 12 }, (_, index) => `Line ${index + 1} of the answer.`).join(
      '\n\n',
    );
    for (let turn = 0; turn < 15; turn++) {
      const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
      await request.post(`/api/explorations/${explorationId}/submit`, {
        data: {
          forkId: snapshot.forks[0].id,
          globalMessage: `Question ${turn}`,
          id: `turn${String(turn).padStart(6, '0')}`,
          newFork: false,
          fileIds: [],
        },
      });
      await deliverAndAnswer(request, explorationId, long);
    }
    await detachFakeSession(request);
    const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
    const first = snapshot.messages.find(
      (message: { role: string }) => message.role === 'assistant',
    );
    await request.post(`/api/explorations/${explorationId}/bookmarks`, {
      data: {
        forkId: first.forkId,
        messageId: first.id,
        quote: 'bookmarked',
        startOffset: 4,
        endOffset: 14,
      },
    });

    await page.goto(`/e/${explorationId}`);
    await expect(page.getByText('The bookmarked words are here.')).toBeAttached();
    await scrollPageTo(page, 'end');
    await page
      .locator('.exploration-header .title-group')
      .getByRole('button', { name: 'Bookmarks (1)' })
      .click();
    await page.getByRole('list', { name: 'Bookmarks' }).getByRole('link').click();
    await expect(page.getByText('The bookmarked words are here.')).toBeInViewport();
  });
});
