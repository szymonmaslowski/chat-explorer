import { deflateSync } from 'node:zlib';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { fakeRunner, newChat } from './coordinator-helpers';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  shimId,
  test,
  scrollPageTo,
} from './helpers';

test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

// A grey picture shaped like a phone's screenshot, so its thumbnail is tall.
function screenshotPng(width = 108, height = 234) {
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let value = 0xffffffff;
    for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff]! ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc(typed));
    return Buffer.concat([length, typed, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(0, 9);
  const rows = Buffer.alloc((width + 1) * height, 0x99);
  for (let row = 0; row < height; row++) rows[row * (width + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Two lines on a phone, whatever the font, with the bookmark icon beside it.
const longTitle = 'Compact header: a much longer name that needs two lines';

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
  // name has the row's whole width but the menu button and scrolling to the bottom, and wraps to
  // two lines at most, whatever the font's width.
  const titleRow = header.locator('.title-row');
  const rowBox = (await titleRow.boundingBox())!;
  const titleBox = (await header.locator('.title-group').boundingBox())!;
  const buttonsBox = (await titleRow.locator('.title-actions').boundingBox())!;
  const rowGap = await titleRow.evaluate((row) => parseFloat(getComputedStyle(row).columnGap));
  expect(titleBox.width).toBeGreaterThanOrEqual(rowBox.width - buttonsBox.width - rowGap - 1);
  const lineHeight = await header
    .locator('.title')
    .evaluate((title) => parseFloat(getComputedStyle(title).lineHeight));
  expect(titleBox.height).toBeLessThan(lineHeight * 2.5);
  // The theme stays in the bar above; the chat's settings are in the menu with the actions.
  await expect(header.getByRole('button', { name: 'Chat settings' })).toHaveCount(0);
  await expect(header.locator('.bar').getByRole('button', { name: /^Theme/ })).toBeVisible();
  // All on one line: the links, the state and theme, with no dot between the links.
  const homeBox = (await header.getByRole('link', { name: 'Chats' }).boundingBox())!;
  for (const part of [
    header.locator('.bar').getByRole('link', { name: 'Notes' }),
    header.locator('.status'),
    header.locator('.bar').getByRole('button', { name: /^Theme/ }),
  ]) {
    const box = (await part.boundingBox())!;
    expect(Math.abs(box.y + box.height / 2 - (homeBox.y + homeBox.height / 2))).toBeLessThan(4);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
  await expect(header.locator('.links')).toHaveText(/^Chat\s*Notes$/);
  expect((await header.locator('.status .label').boundingBox())!.width).toBeGreaterThan(30);
  // The badge's wider tap target stops short of the button beside it.
  const scrollBox = (await header
    .getByRole('button', { name: 'Scroll to the bottom' })
    .boundingBox())!;
  expect(
    await page.evaluate(
      ([x, y]) => document.elementFromPoint(x!, y!)?.closest('button')?.textContent?.trim(),
      [scrollBox.x + 1, scrollBox.y + scrollBox.height / 2],
    ),
  ).toBe('Scroll to the bottom');
  // The bookmarks badge, scrolling to the bottom, the Brief toggle and the menu button.
  await expect(titleRow.getByRole('button')).toHaveCount(4);
  await expect(header.locator('code')).toHaveCount(0);

  await header.getByRole('button', { name: 'Fork actions' }).click();
  const menu = page.getByRole('menu', { name: 'Fork actions' });
  await expect(menu.getByRole('menuitem')).toHaveText([
    `Copy ID ${fork.id}`,
    /^Mark (un)?read\s*$/,
    /^Archive fork\s*$/,
    /^Chat settings\s*$/,
  ]);
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(360);

  await menu.getByRole('menuitem', { name: /Copy ID/ }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fork.id);
  await expect(menu.getByRole('menuitem', { name: /Copied/ })).toBeVisible();

  // The bookmarks open from the badge by the name, not from the menu.
  await header.locator('.title-group').getByRole('button', { name: 'Bookmarks (1)' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Bookmarks' })).toBeVisible();

  // Archiving still asks to confirm, then closes the menu.
  await header.getByRole('button', { name: 'Fork actions' }).click();
  await menu.getByRole('menuitem', { name: 'Archive fork' }).click();
  await menu.getByRole('menuitem', { name: 'Confirm' }).click();
  await expect(menu).toHaveCount(0);
  await expect(header.locator('.title-row').getByRole('img', { name: 'Archived' })).toBeVisible();
});

test('marks the fork name with its bookmarks, an unread answer and archiving', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  const [main] = (
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot
  ).forks;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'Icons fork', newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'The answer in the fork.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const fork = snapshot.forks.find((candidate) => candidate.summary === 'Icons fork')!;
  const answer = snapshot.messages.findLast((message) => message.forkId === fork.id)!;

  await page.goto(`/e/${explorationId}/f/${fork.id}`);
  const titleRow = page.locator('.exploration-header .title-row');
  const icons = titleRow.locator('.fork-title-icons');
  // No bookmarks: no bookmark icon. The new answer shows as the blue dot.
  await expect(titleRow.getByRole('img', { name: 'New answer' })).toBeVisible();
  await expect(titleRow.getByRole('button', { name: /^Bookmarks/ })).toHaveCount(0);

  for (const [quote, startOffset] of [
    ['answer', 4],
    ['fork', 18],
  ] as const) {
    await request.post(`/api/explorations/${explorationId}/bookmarks`, {
      data: {
        forkId: fork.id,
        messageId: answer.id,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
      },
    });
  }
  const bookmarks = titleRow.getByRole('button', { name: 'Bookmarks (2)' });
  await expect(bookmarks).toBeVisible();
  await expect(bookmarks.locator('text')).toHaveText('2');
  // A thumb a little off the small badge still opens the bookmarks. A mouse click, since a tap
  // gets nudged onto the nearest button by the browser.
  const badgeBox = (await bookmarks.boundingBox())!;
  await page.mouse.click(badgeBox.x + badgeBox.width / 2, badgeBox.y - 8);
  await expect(page.getByRole('list', { name: 'Bookmarks' })).toBeVisible();
  await page.mouse.click(badgeBox.x + badgeBox.width / 2, badgeBox.y + badgeBox.height + 8);
  await expect(page.getByRole('list', { name: 'Bookmarks' })).toHaveCount(0);

  // Seen for a moment, the answer counts as read and the dot goes.
  await expect(titleRow.getByRole('img', { name: 'New answer' })).toHaveCount(0, {
    timeout: 10_000,
  });

  await request.post(`/api/forks/${fork.id}/archive`);
  await expect(titleRow.getByRole('img', { name: 'Archived' })).toBeVisible();
  // The icons follow the name, after the bookmarks.
  await expect(icons.locator(':scope > *')).toHaveCount(2);
  const nameBox = (await titleRow.locator('.title').boundingBox())!;
  const iconsBox = (await icons.boundingBox())!;
  expect(iconsBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width - 1);
});

test('works the fork actions menu from the keyboard', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  await detachFakeSession(request);
  // Read, so the item after Copy ID is Mark unread, which needs no confirming.
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const answer = snapshot.messages.find((message) => message.role === 'assistant')!;
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: { messageIds: [answer.id] },
  });
  await page.goto(`/e/${explorationId}`);
  const button = page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' });
  const menu = page.getByRole('menu', { name: 'Fork actions' });

  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: /Copy ID/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem').nth(1)).toBeFocused();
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

test('keeps Submit on the first line while the tools beside it wrap', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  await detachFakeSession(request);
  // Narrower than the tools and Submit need on one line, as when read-aloud adds a button.
  await page.setViewportSize({ width: 280, height: 700 });
  await page.goto(`/e/${explorationId}`);
  const replyBar = page.locator('.reply-bar');

  const firstTool = (await replyBar.locator('.new-fork-toggle').boundingBox())!;
  const submit = (await replyBar.getByRole('button', { name: 'Submit' }).boundingBox())!;
  expect(Math.abs(submit.y - firstTool.y)).toBeLessThan(2);
  expect(submit.x + submit.width).toBeLessThanOrEqual(280);
  const expand = (await replyBar.getByRole('button', { name: 'Expand' }).boundingBox())!;
  expect(expand.y).toBeGreaterThan(firstTool.y + firstTool.height - 1);
  expect(expand.x + expand.width).toBeLessThan(submit.x);
});

test('grows an expanded saved comment in place, under the menus', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Alpha paragraph here.\n\nBravo paragraph here.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const message = snapshot.messages.at(-1)!;
  const body = Array.from(
    { length: 30 },
    (_, index) => `Line ${index + 1} of a long comment.`,
  ).join('\n');
  // Pictures don't shrink, so with them the card's content outgrows a short area.
  const fileIds: string[] = [];
  for (const name of ['first.png', 'second.png']) {
    const uploaded = await (
      await request.post('/api/files', {
        multipart: {
          file: { name, mimeType: 'image/png', buffer: screenshotPng() },
        },
      })
    ).json();
    fileIds.push(uploaded.id);
  }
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
        body,
        fileIds: quote === 'Alpha' ? fileIds : [],
      },
    });
  }
  // A short screen, as when a phone's keyboard is open.
  await page.setViewportSize({ width: 360, height: 520 });
  await page.goto(`/e/${explorationId}`);
  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Show all drafts' }).click();
  const card = page.locator('.comment-card').first();
  await card.getByRole('button', { name: 'Expand' }).click();
  await expect(card).toHaveClass(/body-expanded/);

  // The card grows in place with the whole text: no inner scrollbar, its buttons under the text.
  const cardBody = card.locator('.body');
  expect(
    await cardBody.evaluate((element) => element.scrollHeight - element.clientHeight),
  ).toBeLessThanOrEqual(1);
  expect(await card.evaluate((element) => getComputedStyle(element).position)).not.toBe('fixed');
  const bodyBox = (await cardBody.boundingBox())!;
  const remove = (await card.getByRole('button', { name: 'Delete' }).boundingBox())!;
  expect(remove.y).toBeGreaterThanOrEqual(bodyBox.y + bodyBox.height - 1);

  // The drafts menu opens over the card, not behind it.
  await page.getByRole('button', { name: 'Drafts' }).click();
  const item = page.getByRole('menuitem', { name: 'Hide all drafts' });
  await expect(item).toBeVisible();
  const itemBox = (await item.boundingBox())!;
  const onTop = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x!, y!)?.textContent?.trim(),
    [itemBox.x + itemBox.width / 2, itemBox.y + itemBox.height / 2],
  );
  expect(onTop).toBe('Hide all drafts');
});

test.describe('in a wide column', () => {
  test.use({ viewport: { width: 1100, height: 700 }, hasTouch: false });

  test('keeps the fork actions and copying its ID beside its name', async ({ page, request }) => {
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Start' } })
    ).json();
    await attachFakeSession(request, explorationId);
    await deliverAndAnswer(request, explorationId, 'First answer.');
    await detachFakeSession(request);
    await page.goto(`/e/${explorationId}`);
    const header = page.locator('.exploration-header');
    await expect(header.getByRole('button', { name: 'Scroll to the bottom' })).toBeVisible();
    await expect(header.getByRole('button', { name: /^Mark (un)?read$/ })).toBeVisible();
    await expect(header.getByRole('button', { name: /^Copy ID fork_/ })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Fork actions' })).toHaveCount(0);

    // Narrowed to a phone's width, the same page folds them into the menu.
    await page.setViewportSize({ width: 360, height: 700 });
    await expect(header.getByRole('button', { name: 'Fork actions' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Scroll to the bottom' })).toBeVisible();
    await expect(header.getByRole('button', { name: /^Copy ID fork_/ })).toHaveCount(0);

    // A menu left open while the column widens stays closed when it narrows again.
    await header.getByRole('button', { name: 'Fork actions' }).click();
    await expect(page.getByRole('menu', { name: 'Fork actions' })).toBeVisible();
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect(header.getByRole('button', { name: 'Fork actions' })).toHaveCount(0);
    await page.setViewportSize({ width: 360, height: 700 });
    await expect(header.getByRole('button', { name: 'Fork actions' })).toBeVisible();
    await expect(page.getByRole('menu', { name: 'Fork actions' })).toHaveCount(0);
  });
});

test('shows the fork actions menu over the reply box on a short screen', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  const [main] = (
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot
  ).forks;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'A fork to archive', newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'The answer in the fork.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const fork = snapshot.forks.find((candidate) => candidate.summary === 'A fork to archive')!;
  // About a phone with its keyboard up.
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto(`/e/${explorationId}/f/${fork.id}`);
  await page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' }).click();
  const last = page.getByRole('menu', { name: 'Fork actions' }).getByRole('menuitem').last();
  await expect(last).toHaveText(/Chat settings/);
  const box = (await last.boundingBox())!;
  const onTop = await page.evaluate(
    ([x, y]) =>
      document.elementFromPoint(x!, y!)?.closest('[role="menuitem"]')?.textContent?.trim(),
    [box.x + box.width / 2, box.y + box.height / 2],
  );
  expect(onTop).toBe('Chat settings');
});

test('keeps the banner with the unsent count at the top of a long fork', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const long = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the answer.`).join(
    '\n\n',
  );
  await deliverAndAnswer(request, explorationId, long);
  await detachFakeSession(request);
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByText('Line 40 of the answer.')).toBeAttached();
  const banners = page.locator('.banners');
  const header = page.locator('.exploration-header');

  // The daemon can't take the change: it waits, and the banner says so. The page counts that as
  // offline, as it does a lost connection.
  await page.route('**/reply-draft', (route) => route.abort());
  await page.getByPlaceholder('Reply to Claude').fill('Typed while the daemon is away');
  await expect(banners).toContainText(/Offline · \d+ changes? will send when online/, {
    timeout: 10_000,
  });
  await scrollPageTo(page, 'end');
  await expect(banners).toBeInViewport();
  const bannerBox = (await banners.boundingBox())!;
  expect(bannerBox.y).toBe(0);
  // The fork's header sticks just under the banner, not behind it.
  expect(Math.abs((await header.boundingBox())!.y - bannerBox.height)).toBeLessThan(1);
  await expect(page.locator('.status .label')).not.toContainText('waiting');

  await page.unroute('**/reply-draft');
  await expect(banners).toHaveText('', { timeout: 20_000 });
});

test('draws the page under the gesture bar in its own colour', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    /viewport-fit=cover/,
  );
  const colours = await page.evaluate(() => [
    getComputedStyle(document.documentElement).backgroundColor,
    getComputedStyle(document.body).backgroundColor,
  ]);
  expect(colours[0]).toBe(colours[1]);
  expect(colours[0]).toBe('rgb(22, 22, 21)');
});

test.describe('on a phone that fits the page to its widest line', () => {
  // A mobile browser lays the page out as wide as its widest line, and as much taller, so the
  // header and the reply box, which stick to that layout, no longer fit on the screen together.
  test.use({ isMobile: true });

  test('a link with its own words to a fork with a long title stays inside the screen', async ({
    page,
    request,
  }) => {
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Start' } })
    ).json();
    const snapshot = (await (
      await request.get(`/api/explorations/${explorationId}`)
    ).json()) as Snapshot;
    const forkId = snapshot.forks[0]!.id;
    await attachFakeSession(request, explorationId);
    await request.patch(`/api/internal/forks/${forkId}`, {
      data: { shimId, summary: 'Token use of new forks: context builder and forking' },
    });
    await deliverAndAnswer(
      request,
      explorationId,
      `Some text first, and then [the plan for the token work](/e/${explorationId}/f/${forkId}) with more after it.`,
    );
    await detachFakeSession(request);

    await page.goto(`/e/${explorationId}/f/${forkId}`);
    const label = page.locator('.message.assistant a.ref-worded .ref-label');
    await expect(label).toContainText('Token use of new forks');
    const layout = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(layout).toEqual({ width: 360, height: 780, scrollWidth: 360 });
    const header = (await page.locator('.exploration-header').boundingBox())!;
    const replyBox = (await page.locator('[data-dock] .reply-bar').boundingBox())!;
    expect(header.y).toBeGreaterThanOrEqual(0);
    expect(replyBox.y + replyBox.height).toBeLessThanOrEqual(780);
    // The title is cut, as in a chip without words.
    expect(
      await label.locator('.ref-title').evaluate((title) => title.scrollWidth > title.clientWidth),
    ).toBe(true);
  });
});

test('keeps the reply box above the gesture bar by its maximum inset, which never changes', async ({
  page,
  request,
  context,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'First answer.');
  await page.goto(`/e/${explorationId}`);
  const dock = page.locator('.dock');
  await expect(dock).toBeVisible();
  // The inset is 0 while Chrome shows its bottom bar; only the maximum stays at the bar's height.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 0, bottomMax: 15 } });
  await expect(dock).toHaveCSS('padding-bottom', '15px');
});

for (const width of [360, 390]) {
  test(`keeps scrolling to the bottom and the Brief toggle out of the menu, left of it, at ${width} px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 780 });
    const { explorationId } = await (
      await request.post('/api/explorations', {
        data: { message: 'A question long enough to fill both lines of the name in the header' },
      })
    ).json();
    await attachFakeSession(request, explorationId);
    const answer = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}.`).join('\n\n');
    await deliverAndAnswer(request, explorationId, answer);
    await detachFakeSession(request);

    await page.goto(`/e/${explorationId}`);
    await expect(page.getByText('Paragraph 60.')).toBeAttached();
    const header = page.locator('.exploration-header');
    const scroll = header.getByRole('button', { name: 'Scroll to the bottom' });
    const toggle = header.getByRole('button', { name: 'Show the Brief' });
    const menuButton = header.getByRole('button', { name: 'Fork actions' });
    const scrollBox = (await scroll.boundingBox())!;
    const toggleBox = (await toggle.boundingBox())!;
    const menuBox = (await menuButton.boundingBox())!;
    // From the right: the menu button, the Brief toggle, then scrolling to the bottom, side by side
    // on one line.
    expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(menuBox.x);
    expect(menuBox.x - (toggleBox.x + toggleBox.width)).toBeLessThan(12);
    expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(toggleBox.x);
    expect(toggleBox.x - (scrollBox.x + scrollBox.width)).toBeLessThan(12);
    expect(Math.abs(scrollBox.y - menuBox.y)).toBeLessThan(2);
    expect(Math.abs(toggleBox.y - menuBox.y)).toBeLessThan(2);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );

    await menuButton.click();
    await expect(
      page.getByRole('menu', { name: 'Fork actions' }).getByRole('menuitem', {
        name: 'Scroll to the bottom',
      }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');

    await scrollPageTo(page, 0);
    await scroll.click();
    await expect(page.getByText('Paragraph 60.')).toBeInViewport();
  });
}

// A fork with a title far too long for a phone, so a chip for it is always cut.
const chipTitle = 'Phone: a fork whose title is much too long to fit in a chip beside two buttons';

// A touch on a chip shows two thumb-sized buttons, open and copy ID, at the chip's right end inside
// its border. The title gives them the room, and neither the chip nor the page gets wider than the
// screen.
async function expectButtonsInsideChip(page: Page, chip: Locator, forkId: string, plain = true) {
  const title = chip.locator('.ref-title');
  const titleBefore = plain ? (await title.boundingBox())!.width : 0;
  // The line that holds the chip: it keeps its height when the chip is armed.
  const line = chip.locator('xpath=ancestor::*[self::p or self::li][1]');
  const [lineBefore, chipBefore] = [(await line.boundingBox())!, (await chip.boundingBox())!];
  await chip.locator('.ref-id').tap();
  const actions = chip.locator('.ref-actions');
  await expect(actions.getByRole('button').first()).toBeVisible();
  const buttons = actions.getByRole('button');
  await expect(buttons).toHaveCount(2);
  await expect(buttons.nth(0)).toHaveAccessibleName(new RegExp(`^Open ${forkId}`));
  await expect(buttons.nth(1)).toHaveAccessibleName(`Copy ID ${forkId}`);

  // Inside the chip's box, in its right end.
  const [chipBox, actionsBox] = [(await chip.boundingBox())!, (await actions.boundingBox())!];
  expect(actionsBox.x).toBeGreaterThanOrEqual(chipBox.x);
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 1);
  if (plain) {
    expect(chipBox.x + chipBox.width - (actionsBox.x + actionsBox.width)).toBeLessThan(12);
    // The title was cut sooner, to leave them room.
    expect((await title.boundingBox())!.width).toBeLessThan(titleBefore - 40);
    expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  }
  // The line keeps its height: the buttons stand out of the chip, above and below it, centred on
  // it, and the text in the chip is centred too.
  expect(Math.abs((await line.boundingBox())!.height - lineBefore.height)).toBeLessThan(1);
  const [openOutline, copyOutline] = [
    (await buttons.nth(0).boundingBox())!,
    (await buttons.nth(1).boundingBox())!,
  ];
  if (plain) {
    expect(Math.abs(chipBox.height - chipBefore.height)).toBeLessThan(1);
    const chipMiddle = chipBox.y + chipBox.height / 2;
    for (const box of [openOutline, copyOutline]) {
      expect(box.y).toBeLessThan(chipBox.y - 3);
      expect(box.y + box.height).toBeGreaterThan(chipBox.y + chipBox.height + 3);
      expect(Math.abs(box.y + box.height / 2 - chipMiddle)).toBeLessThan(2);
    }
    const idBox = (await chip.locator('.ref-id').boundingBox())!;
    expect(Math.abs(idBox.y + idBox.height / 2 - chipMiddle)).toBeLessThan(2.5);
  }
  // A thumb tall and wide, side by side, open first.
  const [openBox, copyBox] = [
    (await buttons.nth(0).boundingBox())!,
    (await buttons.nth(1).boundingBox())!,
  ];
  for (const box of [openBox, copyBox]) {
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(40);
  }
  expect(copyBox.x).toBeGreaterThanOrEqual(openBox.x + openBox.width - 1);
  // The page keeps the screen's width.
  expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  return buttons;
}

test('an armed chip holds its open and copy buttons inside its border, in answers and messages', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Name the fork' } })
  ).json();
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const forkId = snapshot.forks[0]!.id;
  await attachFakeSession(request, explorationId);
  await request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary: chipTitle } });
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
      content: `Started ${forkId} for you, and it goes on.\n\n- an item that names ${forkId}\n\n[the plan](/e/${explorationId}/f/${forkId}#m-${firstMessageId}) is above.`,
    },
  });
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: answeringForkId, globalMessage: `See ${forkId} please.` },
  });
  await deliverAndAnswer(request, explorationId, 'Seen.');
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}`);
  // The user's messages open folded.
  await page
    .locator('.message.user')
    .last()
    .getByRole('button', { name: 'Show the message' })
    .click();
  const chips = page.locator('.message a.ref-chip');
  // The answer's paragraph and list item, the link with words, and the user's own message.
  await expect(chips).toHaveCount(4);

  const buttons = await expectButtonsInsideChip(page, chips.nth(0), forkId);
  // A second touch on the chip lets go of them.
  await chips.nth(0).locator('.ref-id').tap();
  await expect(chips.nth(0).locator('.ref-actions')).toHaveCount(0);

  // The copy button copies the id, and shows it was done.
  await chips.nth(0).locator('.ref-id').tap();
  await buttons.nth(1).tap();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(forkId);
  await expect(buttons.nth(1)).toHaveAccessibleName('Copied');
  await expect(chips.nth(0).locator('.ref-actions').getByRole('button').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(chips.nth(0).locator('.ref-actions')).toHaveCount(0);

  await expectButtonsInsideChip(page, chips.nth(1), forkId);
  await expectButtonsInsideChip(page, chips.nth(3), forkId);
  // The link with words wraps in its paragraph; its buttons end its last line, inside its border.
  await expectButtonsInsideChip(page, chips.nth(2), forkId, false);
  // The open button goes there.
  await chips.nth(2).getByRole('button', { name: /^Open/ }).tap();
  await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
});

test('an armed chip holds its buttons inside its border on a request card and in the Brief', async ({
  page,
  request,
}) => {
  // A request card: "Branches from" names the fork that asks, whose title is long.
  const { explorationId, mainForkId } = await newChat(request, 'Plan the work');
  await attachFakeSession(request, explorationId);
  await request.patch(`/api/internal/forks/${mainForkId}`, {
    data: { shimId, summary: chipTitle },
  });
  await detachFakeSession(request);
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.tool(lease.toolsToken, 'request_fork', { title: 'Research', brief: 'Look it up.' });

  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  const branchChip = card.locator('.branch-point a.ref-chip');
  await expect(branchChip).toHaveCount(1);
  await expectButtonsInsideChip(page, branchChip, mainForkId);
  const [cardBox, chipBox] = [(await card.boundingBox())!, (await branchChip.boundingBox())!];
  expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);

  // The Brief names a side fork with a long title.
  const briefChat = await answeredChat(request);
  const snapshot = (await (await request.get(`/api/explorations/${briefChat}`)).json()) as Snapshot;
  const answer = snapshot.messages.find((message) => message.role === 'assistant')!;
  const child = (await (await request.post(`/api/messages/${answer.id}/fork`, { data: {} })).json())
    .id as string;
  await request.post(`/api/explorations/${briefChat}/submit`, {
    data: { forkId: answer.forkId, globalMessage: 'Sum it up' },
  });
  await attachFakeSession(request, briefChat);
  await request.patch(`/api/internal/forks/${child}`, { data: { shimId, summary: chipTitle } });
  await deliverAndAnswer(
    request,
    briefChat,
    `Done.\n\n<brief>\nThe side question lives in ${child}.\n</brief>`,
  );
  await detachFakeSession(request);
  await page.goto(`/e/${briefChat}?view=brief`);
  const briefChip = page.getByRole('region', { name: 'Brief' }).locator('a.ref-chip');
  await expect(briefChip).toHaveCount(1);
  await expectButtonsInsideChip(page, briefChip, child);
});

test('an armed chip keeps its buttons in a narrow spot, is no link while armed, and tells a failed copy', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Name the fork' } })
  ).json();
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const forkId = snapshot.forks[0]!.id;
  await attachFakeSession(request, explorationId);
  await request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary: chipTitle } });
  // A list in a list in a list, then a quoted list: the chip's line is narrow.
  await deliverAndAnswer(
    request,
    explorationId,
    `- a\n  - b\n    - c\n      > - d\n      > - e ${forkId}`,
  );
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}`);
  const chip = page.locator('.message a.ref-chip');
  await expect(chip).toHaveCount(1);
  const [lineBox] = [
    await chip.evaluate((element) => element.parentElement!.getBoundingClientRect().width),
  ];
  expect(lineBox).toBeLessThan(200);

  await chip.locator('.ref-id').tap();
  const actions = chip.locator('.ref-actions');
  await expect(actions.getByRole('button')).toHaveCount(2);
  // Both buttons are whole, inside the chip, and the chip and the page stay on the screen.
  const chipBox = (await chip.boundingBox())!;
  for (const name of [/^Open/, /^Copy ID/]) {
    const box = (await actions.getByRole('button', { name }).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(chipBox.x);
    expect(box.x + box.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 1);
    expect(box.width).toBeGreaterThanOrEqual(40);
  }
  expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // While armed, the chip is a labelled group, not a link around buttons.
  await expect(chip).not.toHaveAttribute('href');
  await expect(chip).toHaveAttribute('role', 'group');
  await page.keyboard.press('Escape');
  await expect(chip).toHaveAttribute('href', /^\/e\//);
  await expect(chip).not.toHaveAttribute('role');

  // A copy that fails says so, and one the older way still works.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    document.execCommand = () => false;
  });
  await chip.locator('.ref-id').tap();
  const copy = chip.locator('.ref-copy');
  await copy.tap();
  await expect(chip.getByRole('button', { name: `Could not copy ${forkId}` })).toBeVisible();
  await expect(copy).toHaveClass(/failed/);
  await expect(chip.getByRole('button', { name: `Copy ID ${forkId}` })).toBeVisible();
  await page.evaluate(() => {
    document.execCommand = () => true;
  });
  await copy.tap();
  await expect(chip.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect(copy).not.toHaveClass(/failed/);
  // The older way selects a hidden field, which takes the focus: the button gets it back.
  await copy.focus();
  await page.keyboard.press('Enter');
  await expect(chip.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect(copy).toBeFocused();
});

test('an armed chip deep in nested lists stays on a 320 px screen, with its buttons', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Name the fork' } })
  ).json();
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const forkId = snapshot.forks[0]!.id;
  await attachFakeSession(request, explorationId);
  await request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary: chipTitle } });
  await deliverAndAnswer(
    request,
    explorationId,
    `- a\n  - b\n    - c\n      > - d\n      > - e ${forkId}`,
  );
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}`);
  const chip = page.locator('.message a.ref-chip');
  await chip.locator('.ref-id').tap();
  const actions = chip.locator('.ref-actions');
  await expect(actions.getByRole('button')).toHaveCount(2);
  // Both buttons are on the screen, whatever the indent, and the chip holds them.
  const chipBox = (await chip.boundingBox())!;
  for (const name of [/^Open/, /^Copy ID/]) {
    const box = (await actions.getByRole('button', { name }).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.x + box.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 1);
  }
  expect(chipBox.x).toBeGreaterThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  // It goes back where it was when it is let go.
  await page.keyboard.press('Escape');
  await expect(chip).not.toHaveClass(/ref-armed/);
  expect(await chip.evaluate((element) => element.style.getPropertyValue('--ref-shift'))).toBe('');
});

// What a touch at a point of the page lands on: the button there, if there is one.
const buttonAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([pointX, pointY]) => document.elementFromPoint(pointX!, pointY!)?.closest('button')?.className,
    [x, y],
  );

for (const screen of [360, 1100]) {
  test(`an armed chip's buttons and the block's buttons do not overlap, at ${screen} px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: screen, height: 780 });
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Name the fork' } })
    ).json();
    const snapshot = (await (
      await request.get(`/api/explorations/${explorationId}`)
    ).json()) as Snapshot;
    const forkId = snapshot.forks[0]!.id;
    await attachFakeSession(request, explorationId);
    await request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary: chipTitle } });
    // The chip is on the last line of its paragraph, so the block's buttons go right under it.
    await deliverAndAnswer(request, explorationId, `First paragraph.\n\nSee ${forkId}`);
    await detachFakeSession(request);

    await page.goto(`/e/${explorationId}`);
    const chip = page.locator('.message a.ref-chip');
    await chip.locator('.ref-id').tap();
    const chipButtons = chip.locator('.ref-actions').getByRole('button');
    await expect(chipButtons).toHaveCount(2);
    const bar = page.locator('.selection-actions');
    await expect(bar.getByRole('button').first()).toBeVisible();
    // Settled: the bar goes where it goes once the chip's buttons are there.
    await expect
      .poll(async () => {
        const [chipBox, barBox] = [
          (await chipButtons.last().boundingBox())!,
          (await bar.boundingBox())!,
        ];
        return barBox.y >= chipBox.y + chipBox.height;
      })
      .toBe(true);

    // Every button answers a touch at its middle and at its edges, and no other button does.
    for (const button of await chipButtons.all()) {
      const box = (await button.boundingBox())!;
      for (const fraction of [0.1, 0.5, 0.9]) {
        expect(await buttonAt(page, box.x + box.width / 2, box.y + box.height * fraction)).toMatch(
          /ref-action/,
        );
      }
    }
    for (const button of await bar.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      for (const fraction of [0.1, 0.5, 0.9]) {
        expect(await buttonAt(page, box.x + box.width / 2, box.y + box.height * fraction)).toMatch(
          /comment-button/,
        );
      }
    }
  });
}

// A comment another fork's agent drafted, and a note, both naming forks with long titles, in a chat
// where the coordinator's fork asks for nothing.
async function chatWithDraftedComment(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Research caching' } })
  ).json();
  const runner = fakeRunner(request);
  const claim = async () => {
    let lease = null;
    for (let attempt = 0; attempt < 3 && !lease; attempt += 1) {
      ({ lease } = await runner.call('claim', {
        runnerId: 'e2e-runner',
        explorationId,
        waitMs: 5_000,
      }));
    }
    const { messages } = await runner.call(`forks/${lease.forkId}/input`, {
      leaseId: lease.leaseId,
    });
    return { lease, messages };
  };
  const main = await claim();
  const mainForkId: string = main.lease.forkId;
  await runner.tool(main.lease.toolsToken, 'set_fork_summary', { summary: chipTitle });
  await runner.call(`forks/${mainForkId}/turn/start`, { leaseId: main.lease.leaseId });
  await runner.call(`forks/${mainForkId}/answer`, {
    leaseId: main.lease.leaseId,
    content: 'Use Redis.',
    seenUpTo: main.messages.at(-1).id,
  });
  await runner.call(`forks/${mainForkId}/turn/finish`, {
    leaseId: main.lease.leaseId,
    upToMessageId: main.messages.at(-1).id,
  });
  await runner.call(`forks/${mainForkId}/release`, { leaseId: main.lease.leaseId });
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: mainForkId, globalMessage: 'Side topic', newFork: true },
  });
  const side = await claim();
  const sideForkId: string = side.lease.forkId;
  await runner.tool(side.lease.toolsToken, 'set_fork_summary', { summary: `${chipTitle} (side)` });
  await runner.tool(side.lease.toolsToken, 'draft_comment', {
    forkId: mainForkId,
    text: `From the side fork, about ${mainForkId} and more text.`,
  });
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  await request.post(`/api/explorations/${explorationId}/notes`, {
    data: { groupId: group.id, topic: 'A note', description: `See ${mainForkId} for more.` },
  });
  return { explorationId: explorationId as string, mainForkId, sideForkId };
}

test('an armed chip on a drafted comment stays inside its card, cuts its title, and its buttons answer a touch', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId, mainForkId, sideForkId } = await chatWithDraftedComment(request);
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.comment-card.draft');
  const line = card.locator('.drafted-by');
  const chip = line.locator('a.ref-chip');
  await expect(chip).toHaveCount(1);
  const [cardBox, lineBefore] = [(await card.boundingBox())!, (await line.boundingBox())!];
  const insideCard = async () => {
    const box = (await chip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(cardBox.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
  };
  // Not armed, the chip already stays inside its card, its title cut.
  await insideCard();
  const title = chip.locator('.ref-title');
  expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);

  await chip.locator('.ref-id').tap();
  const buttons = chip.locator('.ref-actions').getByRole('button');
  await expect(buttons).toHaveCount(2);
  await insideCard();
  expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  // The line keeps its height.
  expect(Math.abs((await line.boundingBox())!.height - lineBefore.height)).toBeLessThan(1);
  // Both buttons are whole, on the screen and inside the card, and each answers a touch.
  for (const button of await buttons.all()) {
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
    expect(box.x + box.width).toBeLessThanOrEqual(Math.min(cardBox.x + cardBox.width, 360));
    for (const fraction of [0.1, 0.5, 0.9]) {
      expect(await buttonAt(page, box.x + box.width / 2, box.y + box.height * fraction)).toMatch(
        /ref-action/,
      );
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await buttons.nth(1).tap();
  await expect(buttons.nth(1)).toHaveAccessibleName('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sideForkId);
  await buttons.nth(0).tap();
  await expect(page).toHaveURL(`/e/${explorationId}/f/${sideForkId}`);
});

test('an armed chip in a note, which opens when it is touched, ends up inside the note', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await chatWithDraftedComment(request);
  await page.goto(`/e/${explorationId}/notes`);
  const note = page.locator('.note');
  const chip = note.locator('a.ref-chip');
  await chip.locator('.ref-id').tap();
  const buttons = chip.locator('.ref-actions').getByRole('button');
  await expect(buttons).toHaveCount(2);
  // Once the note has opened, where it ends up is checked: the chip was measured while the note
  // was still shut, and must not keep a move made then.
  await expect
    .poll(async () => {
      const [noteBox, chipBox] = [(await note.boundingBox())!, (await chip.boundingBox())!];
      return (
        chipBox.x >= noteBox.x - 0.5 && chipBox.x + chipBox.width <= noteBox.x + noteBox.width + 0.5
      );
    })
    .toBe(true);
  for (const button of await buttons.all()) {
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
  expect(mainForkId).not.toBe('');
});
