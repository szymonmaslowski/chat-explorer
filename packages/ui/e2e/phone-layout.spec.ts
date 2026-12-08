import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

// Fits one line across a phone, but not beside four buttons.
const longTitle = 'Compact header: a mid-length name';

test('keeps a fork header short, with every action in one menu', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  const [main] = (
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot
  ).forks;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: longTitle, newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'The answer in the fork.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const fork = snapshot.forks.find((candidate) => candidate.summary === longTitle)!;
  const answer = snapshot.messages.findLast((message) => message.forkId === fork.id)!;
  await request.post(`/api/explorations/${explorationId}/bookmarks`, {
    data: { forkId: fork.id, messageId: answer.id, quote: 'answer', startOffset: 4, endOffset: 10 },
  });

  await page.goto(`/e/${explorationId}/f/${fork.id}`);
  const header = page.locator('.exploration-header');
  await expect(header.locator('.title')).toHaveText(longTitle);
  // The top bar, the path and the name on one line: before the menu, the name took two lines
  // beside four buttons and the ID took a row of its own.
  const titleRow = header.locator('.title-row');
  const titleHeight = await header.locator('.title').evaluate((title) => title.clientHeight);
  const lineHeight = await header
    .locator('.title')
    .evaluate((title) => parseFloat(getComputedStyle(title).lineHeight));
  expect(titleHeight).toBeLessThan(lineHeight * 1.5);
  expect((await titleRow.boundingBox())!.height).toBeLessThan(48);
  // The settings and the theme sit in the menu as well, so the bar above takes one line.
  expect((await header.locator('.bar').boundingBox())!.height).toBeLessThan(48);
  await expect(titleRow.getByRole('button')).toHaveCount(1);
  await expect(header.locator('code')).toHaveCount(0);

  await header.getByRole('button', { name: 'Fork actions' }).click();
  const menu = page.getByRole('menu', { name: 'Fork actions' });
  await expect(menu.getByRole('menuitem')).toHaveText([
    `Copy ID ${fork.id}`,
    /^Scroll to the bottom\s*$/,
    /^Bookmarks \(1\)\s*$/,
    /^Mark (un)?read\s*$/,
    /^Archive fork\s*$/,
    /Theme: System/,
  ]);
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Chat settings' })).toBeVisible();
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(360);

  await menu.getByRole('menuitem', { name: /Copy ID/ }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fork.id);
  await expect(menu.getByRole('menuitem', { name: /Copied/ })).toBeVisible();

  await menu.getByRole('menuitem', { name: 'Bookmarks (1)' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Bookmarks' })).toBeVisible();

  // Archiving still asks to confirm, then closes the menu.
  await header.getByRole('button', { name: 'Fork actions' }).click();
  await menu.getByRole('menuitem', { name: 'Archive fork' }).click();
  await menu.getByRole('menuitem', { name: 'Confirm' }).click();
  await expect(menu).toHaveCount(0);
  await expect(header.locator('.archived-label')).toHaveText('Archived');
});

test('fits the reply box to the screen with a long file name and drafts above it', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Look at my files' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Alpha paragraph here.\n\nBravo paragraph here.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const message = snapshot.messages.at(-1)!;
  for (const [quote, startOffset] of [
    ['Alpha', 0],
    ['Bravo', 21],
  ] as const) {
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body: `About ${quote}`,
      },
    });
  }
  await page.goto(`/e/${explorationId}`);
  const replyBar = page.locator('.reply-bar');
  await expect(replyBar.locator('.summary')).toHaveText('2 comments');

  await replyBar.locator('input[type=file]').setInputFiles([
    {
      name: 'Screenshot_20261208_203805_Chrome_with_a_very_long_name.jpg',
      mimeType: 'text/plain',
      buffer: Buffer.from('not really a picture'),
    },
  ]);
  await expect(replyBar.locator('.summary')).toHaveText('2 comments, 1 file');

  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(pageWidth).toBeLessThanOrEqual(360);
  for (const part of [
    replyBar.locator('.file-drafts li'),
    replyBar.locator('.summary'),
    replyBar.getByRole('button', { name: 'Drafts' }),
    replyBar.locator('textarea'),
    replyBar.getByRole('button', { name: 'Submit' }),
  ]) {
    const box = (await part.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
});
