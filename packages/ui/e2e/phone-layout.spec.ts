import { deflateSync } from 'node:zlib';
import { expect, type Locator } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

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

  await page.goto(`/e/${explorationId}/f/${fork.id}?view=thread`);
  const header = page.locator('.exploration-header');
  await expect(header.locator('.title')).toHaveText(longTitle);
  // The name shares its row only with the Brief | Thread switch, and wraps to two lines at most,
  // whatever the font's width. The ID and the fork's buttons share the row under it.
  const titleRow = header.locator('.title-row');
  const rowBox = (await titleRow.boundingBox())!;
  const titleBox = (await header.locator('.title-group').boundingBox())!;
  const switchBox = (await titleRow.getByRole('navigation', { name: 'Fork view' }).boundingBox())!;
  const rowGap = await titleRow.evaluate((row) => parseFloat(getComputedStyle(row).columnGap));
  expect(titleBox.width).toBeGreaterThanOrEqual(rowBox.width - switchBox.width - rowGap - 1);
  const lineHeight = await header
    .locator('.title')
    .evaluate((title) => parseFloat(getComputedStyle(title).lineHeight));
  expect(titleBox.height).toBeLessThan(lineHeight * 2.5);
  // The chat's settings and the theme stay in the bar above.
  await expect(header.locator('.bar').getByRole('button', { name: 'Chat settings' })).toBeVisible();
  await expect(header.locator('.bar').getByRole('button', { name: /^Theme/ })).toBeVisible();
  // All on one line: the links, the state, settings and theme, with no dot between the links.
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
  // The bookmarks badge by the name; the ID's copy button, scrolling to the bottom and the menu
  // button on the row under it.
  await expect(titleRow.getByRole('button')).toHaveCount(1);
  const idRow = header.locator('.id-row');
  await expect(idRow.locator('code')).toHaveText(fork.id);
  await expect(idRow.getByRole('button')).toHaveCount(3);
  await idRow.getByRole('button', { name: 'Copy ID' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fork.id);

  await header.getByRole('button', { name: 'Fork actions' }).click();
  const menu = page.getByRole('menu', { name: 'Fork actions' });
  await expect(menu.getByRole('menuitem')).toHaveText([/^Mark (un)?read\s*$/, /^Archive fork\s*$/]);
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(360);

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

  await page.goto(`/e/${explorationId}/f/${fork.id}?view=thread`);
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
  const [main] = (
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot
  ).forks;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'Keyboard fork', newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'The answer in the fork.');
  await detachFakeSession(request);
  // Read, so the first item is Mark unread, which needs no confirming, and Archive comes after it.
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const fork = snapshot.forks.find((candidate) => candidate.summary === 'Keyboard fork')!;
  const answers = snapshot.messages.filter((message) => message.role === 'assistant');
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: { messageIds: answers.map((answer) => answer.id) },
  });
  await page.goto(`/e/${explorationId}/f/${fork.id}?view=thread`);
  const button = page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' });
  const menu = page.getByRole('menu', { name: 'Fork actions' });

  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: 'Mark unread' })).toBeFocused();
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
  await page.goto(`/e/${explorationId}?view=thread`);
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
  await page.goto(`/e/${explorationId}?view=thread`);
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
  await page.goto(`/e/${explorationId}?view=thread`);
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

  test('keeps the fork actions beside its ID, and folds them into a menu when narrow', async ({
    page,
    request,
  }) => {
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Start' } })
    ).json();
    await attachFakeSession(request, explorationId);
    await deliverAndAnswer(request, explorationId, 'First answer.');
    await detachFakeSession(request);
    await page.goto(`/e/${explorationId}?view=thread`);
    const header = page.locator('.exploration-header');
    await expect(header.getByRole('button', { name: 'Scroll to the bottom' })).toBeVisible();
    await expect(header.getByRole('button', { name: /^Mark (un)?read$/ })).toBeVisible();
    await expect(header.locator('.fork-id code')).toHaveText(/^fork_/);
    await expect(header.getByRole('button', { name: 'Fork actions' })).toHaveCount(0);

    // Narrowed to a phone's width, the same page folds them into the menu.
    await page.setViewportSize({ width: 360, height: 700 });
    await expect(header.getByRole('button', { name: 'Fork actions' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Scroll to the bottom' })).toBeVisible();
    await expect(header.locator('.fork-id code')).toHaveText(/^fork_/);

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
  await page.goto(`/e/${explorationId}/f/${fork.id}?view=thread`);
  await page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' }).click();
  const last = page.getByRole('menu', { name: 'Fork actions' }).getByRole('menuitem').last();
  await expect(last).toHaveText(/Archive fork/);
  const box = (await last.boundingBox())!;
  const onTop = await page.evaluate(
    ([x, y]) =>
      document.elementFromPoint(x!, y!)?.closest('[role="menuitem"]')?.textContent?.trim(),
    [box.x + box.width / 2, box.y + box.height / 2],
  );
  expect(onTop).toBe('Archive fork');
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
  await page.goto(`/e/${explorationId}?view=thread`);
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
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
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

    await page.goto(`/e/${explorationId}/f/${forkId}?view=thread`);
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
  await page.goto(`/e/${explorationId}?view=thread`);
  const dock = page.locator('.dock');
  await expect(dock).toBeVisible();
  // The inset is 0 while Chrome shows its bottom bar; only the maximum stays at the bar's height.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 0, bottomMax: 15 } });
  await expect(dock).toHaveCSS('padding-bottom', '15px');
});

for (const width of [360, 390]) {
  test(`keeps scrolling to the bottom out of the menu, left of it, at ${width} px`, async ({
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

    await page.goto(`/e/${explorationId}?view=thread`);
    await expect(page.getByText('Paragraph 60.')).toBeAttached();
    const header = page.locator('.exploration-header');
    const scroll = header.getByRole('button', { name: 'Scroll to the bottom' });
    const menuButton = header.getByRole('button', { name: 'Fork actions' });
    const scrollBox = (await scroll.boundingBox())!;
    const menuBox = (await menuButton.boundingBox())!;
    // Right beside the menu button, on its left and on its line.
    expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(menuBox.x);
    expect(menuBox.x - (scrollBox.x + scrollBox.width)).toBeLessThan(12);
    expect(Math.abs(scrollBox.y - menuBox.y)).toBeLessThan(2);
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

    await page.evaluate(() => window.scrollTo(0, 0));
    await scroll.click();
    await expect(page.getByText('Paragraph 60.')).toBeInViewport();
  });
}
