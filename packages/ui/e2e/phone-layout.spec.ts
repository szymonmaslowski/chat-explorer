import { expect, type Locator } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

// Long enough to fill most of a phone's width, so four buttons beside it squeezed it.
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
  // Before the menu, four buttons sat beside the name and its ID took a row of its own. Now the
  // name has the row's whole width but the menu button, and wraps to two lines at most, whatever
  // the font's width.
  const titleRow = header.locator('.title-row');
  const rowBox = (await titleRow.boundingBox())!;
  const titleBox = (await header.locator('.title-group').boundingBox())!;
  const menuButtonBox = (await header.getByRole('button', { name: 'Fork actions' }).boundingBox())!;
  const rowGap = await titleRow.evaluate((row) => parseFloat(getComputedStyle(row).columnGap));
  expect(titleBox.width).toBeGreaterThanOrEqual(rowBox.width - menuButtonBox.width - rowGap - 1);
  const lineHeight = await header
    .locator('.title')
    .evaluate((title) => parseFloat(getComputedStyle(title).lineHeight));
  expect(titleBox.height).toBeLessThan(lineHeight * 2.5);
  // The chat's settings and the theme stay in the bar above.
  await expect(header.locator('.bar').getByRole('button', { name: 'Chat settings' })).toBeVisible();
  await expect(header.locator('.bar').getByRole('button', { name: /^Theme/ })).toBeVisible();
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
  ]);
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

test('works the fork actions menu from the keyboard', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  await detachFakeSession(request);
  await page.goto(`/e/${explorationId}`);
  const button = page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' });
  const menu = page.getByRole('menu', { name: 'Fork actions' });

  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: /Copy ID/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Scroll to the bottom' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();

  // A pick closes the menu and gives focus back to its button too.
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();

  // Tabbing past the last item closes the menu.
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Tab');
  await expect(menu).toHaveCount(0);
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
  const expectFits = async (parts: Locator[]) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
    for (const part of [
      ...parts,
      replyBar.locator('textarea'),
      replyBar.getByRole('button', { name: 'Submit' }),
    ]) {
      for (const box of await part.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
      )) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(360);
      }
    }
  };
  const drafts = replyBar.getByRole('button', { name: 'Drafts' });

  await expect(replyBar.locator('.summary')).toHaveText('2 comments');
  await expectFits([replyBar.locator('.summary'), drafts]);

  const file = (name: string) => ({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from('not really a picture'),
  });
  await replyBar
    .locator('input[type=file]')
    .setInputFiles([file('Screenshot_20261208_203805_Chrome_with_a_very_long_name.jpg')]);
  await expect(replyBar.locator('.summary')).toHaveText('2 comments, 1 file');
  await expectFits([replyBar.locator('.file-drafts li'), replyBar.locator('.summary'), drafts]);

  await replyBar
    .locator('input[type=file]')
    .setInputFiles([file('Screenshot_20261208_203838_Chrome_with_a_very_long_name.jpg')]);
  await expect(replyBar.locator('.summary')).toHaveText('2 comments, 2 files');
  await expectFits([replyBar.locator('.file-drafts li'), replyBar.locator('.summary'), drafts]);

  // Only the drafts shown: the eye button becomes "Show text".
  await drafts.click();
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  const showText = replyBar.getByRole('button', { name: 'Show text' });
  await expect(showText).toBeVisible();
  await expectFits([replyBar.locator('.file-drafts li'), replyBar.locator('.summary'), showText]);
});
