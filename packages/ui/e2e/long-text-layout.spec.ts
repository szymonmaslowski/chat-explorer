import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { fakeRunner, newChat } from './coordinator-helpers';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, forkMenu, test } from './helpers';

const width = 400;
const height = 860;

// A mobile browser lays the page out as wide as its widest line and zooms out to show it, so one
// line too long for the screen shrinks the whole chat, and its height grows by the same factor.
test.use({ viewport: { width, height }, isMobile: true, hasTouch: true });

const unbroken = '='.repeat(160);
const longUrl = `https://example.com/report/${'Ab3+z/'.repeat(40)}`;
const tableForkId = 'fork_5mza503wjy';
const tableCommit = '94b8dc8648ad7eda02163c28b66b9c2c9a71103c';
const longTitle = `A fork title far too long for a phone ${'with-a-very-long-unbroken-word-'.repeat(4)}`;

// The page keeps the screen's size, and no element runs past the screen's edge unless it is inside
// a box that scrolls sideways by itself: nothing is cut off where the page ends.
async function expectPageFitsTheScreen(page: Page) {
  const layout = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(layout).toEqual({ width, height, scrollWidth: width });
  const header = (await page.locator('.exploration-header').boundingBox())!;
  expect(header.y).toBeGreaterThanOrEqual(0);
  // The reply box gives way to a comment being written.
  const replyBox = page.locator('[data-dock] .reply-bar');
  if (await replyBox.isVisible()) {
    const box = (await replyBox.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  }
  const cutOff = await page.evaluate((screenWidth) => {
    const scrollsByItself = (element: Element) => {
      for (let box = element.parentElement; box && box.id !== 'app'; box = box.parentElement) {
        if (['auto', 'scroll'].includes(getComputedStyle(box).overflowX)) return true;
      }
      return false;
    };
    return [...document.querySelectorAll('#app *')]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && rect.right > screenWidth + 0.5 && !scrollsByItself(element);
      })
      .map((element) => `${element.tagName.toLowerCase()}.${element.className}`);
  }, width);
  expect(cutOff).toEqual([]);
}

async function expectInside(inner: Locator, outer: Locator) {
  const [innerBox, outerBox] = [(await inner.boundingBox())!, (await outer.boundingBox())!];
  expect(innerBox.x + innerBox.width).toBeLessThanOrEqual(outerBox.x + outerBox.width);
}

const scrollsSideways = (box: Locator) =>
  box.evaluate((element) => element.scrollWidth > element.clientWidth);

// The main fork, named with a long title, answers with long lines and a code block, and asks for a
// change of its own settings, which the card names with a chip, and for a fork with a long title.
async function chatWithLongText(request: APIRequestContext) {
  const { explorationId, mainForkId } = await newChat(request, 'Break the layout');
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const { messages } = await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.tool(lease.toolsToken, 'set_fork_summary', { summary: longTitle });
  await runner.call(`forks/${mainForkId}/answer`, {
    leaseId: lease.leaseId,
    seenUpTo: messages.at(-1).id,
    content: [
      `A rule: ${unbroken}`,
      `A link: ${longUrl}`,
      `An inline id: \`${'fork_'.repeat(30)}\``,
      '```',
      `const line = '${'x'.repeat(200)}';`,
      '```',
      [
        '| Fork | Status | Commit | What |',
        '| --- | --- | --- | --- |',
        `| ${tableForkId} | merged | ${tableCommit} | Long text never widens the page |`,
      ].join('\n'),
    ].join('\n\n'),
  });
  await runner.tool(lease.toolsToken, 'request_fork_settings', {
    forkId: mainForkId,
    coding: true,
  });
  await runner.tool(lease.toolsToken, 'request_fork', { title: longTitle, brief: unbroken });
  return { explorationId, mainForkId };
}

test('long text in an answer and in a request card never widens the page', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await chatWithLongText(request);
  await page.goto(`/e/${explorationId}/f/${mainForkId}?view=thread`);
  const card = page.locator('.request-card.waiting');
  const chip = card.locator('.what a.ref-chip');
  await expect(chip).toHaveCount(1);
  await expect(page.locator('.message.assistant pre')).toBeVisible();
  await expectPageFitsTheScreen(page);

  // The chip stays inside its card, its title cut.
  await expectInside(chip, card);
  expect(
    await chip.locator('.ref-title').evaluate((title) => title.scrollWidth > title.clientWidth),
  ).toBe(true);
  for (const what of await card.locator('.what').all()) await expectInside(what, card);
  // The code block scrolls by itself.
  const codeBlock = page.locator('.message.assistant pre');
  expect(await scrollsSideways(codeBlock)).toBe(true);
  await expectInside(codeBlock, page.locator('.message.assistant'));
  // A wide table scrolls by itself and keeps its ids and commits whole, each on one line.
  const table = page.locator('.message.assistant table');
  expect(await scrollsSideways(table)).toBe(true);
  for (const id of [tableForkId, tableCommit]) {
    const lines = await table.getByRole('cell', { name: id }).evaluate((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    expect(lines, id).toBe(1);
  }
});

test('a failure shows its details in a code block that scrolls inside the screen', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Fail please');
  const runner = fakeRunner(request);
  const details = [
    unbroken,
    'Bun v1.4.6 Linux arm64',
    `Args: "claude" "--tls-extra-distrusted-keys=${'376a1a7082a593dccc20d561'.repeat(6)}"`,
    '',
    'panic(main thread): Trap instruction',
    longUrl,
  ].join('\n');
  for (let attempt = 0; attempt < 3; attempt++) {
    const { lease } = await runner.call('claim', {
      runnerId: 'e2e-runner',
      explorationId,
      waitMs: 5_000,
    });
    await runner.call(`forks/${lease.forkId}/fail`, { leaseId: lease.leaseId, reason: details });
  }
  await page.goto(`/e/${explorationId}/f/${mainForkId}?view=thread`);
  const alert = page.getByRole('alert').filter({ hasText: 'Claude could not answer' });
  await expect(alert).toBeVisible();
  await expectPageFitsTheScreen(page);

  // The heading and Retry stay above the details, which keep their lines in monospace.
  const heading = alert.locator('.run-failed-heading');
  await expect(heading).toContainText('Claude could not answer.');
  await expect(heading.getByRole('button', { name: 'Retry' })).toBeVisible();
  const codeBlock = alert.locator('pre code');
  expect(await codeBlock.textContent()).toBe(details);
  expect(await codeBlock.evaluate((code) => getComputedStyle(code).fontFamily)).toMatch(/mono/);
  const block = alert.locator('pre');
  expect(await scrollsSideways(block)).toBe(true);
  await expectInside(block, alert);
  expect((await heading.boundingBox())!.y).toBeLessThan((await block.boundingBox())!.y);
});

// Stands in for a component written later without care for long text: the page itself keeps such
// text from widening it.
test('a new component with too long a line cannot widen the page', async ({ page, request }) => {
  const { explorationId, mainForkId } = await newChat(request, 'A plain chat');
  await page.goto(`/e/${explorationId}/f/${mainForkId}?view=thread`);
  await expect(page.locator('.exploration-header')).toBeVisible();
  // Styled through the DOM, since the page's content policy blocks style attributes.
  const addToConversation = (style: Record<string, string>, inFlexRow: boolean) =>
    page.locator('.main-column').evaluate(
      (column, { style, inFlexRow, text }) => {
        const line = document.createElement('span');
        line.textContent = text;
        Object.assign(line.style, style);
        const box = document.createElement('div');
        if (inFlexRow) box.style.display = 'flex';
        box.append(line);
        column.prepend(box);
      },
      { style, inFlexRow, text: unbroken },
    );

  // Text in a flex row wraps inside the screen.
  await addToConversation({}, true);
  await expectPageFitsTheScreen(page);

  // A line that may not wrap is cut at the screen's edge, and the page keeps its size.
  await addToConversation({ whiteSpace: 'nowrap' }, false);
  const layout = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(layout).toEqual({ width, height, scrollWidth: width });
});

// The page clips what runs past the screen's edge, so every popup must open inside the screen.
test('comment cards, the fork menu and the bookmarks open inside the screen', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use Redis.\n\nKeep the cache keys short.');
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const answer = snapshot.messages.find(
    (message: { role: string }) => message.role === 'assistant',
  );
  await request.post(`/api/explorations/${explorationId}/bookmarks`, {
    data: {
      forkId: answer.forkId,
      messageId: answer.id,
      quote: 'Redis',
      startOffset: 4,
      endOffset: 9,
    },
  });
  await page.goto(`/e/${explorationId}?view=thread`);

  await page.getByText('Keep the cache keys short.').tap();
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const editor = page.locator('.opened-comments .comment-editor');
  await expect(editor).toBeVisible();
  await expectPageFitsTheScreen(page);
  await editor.locator('textarea').fill(`Why short? ${longUrl}`);
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.opened-comments .comment-card')).toContainText('Why short?');
  await expectPageFitsTheScreen(page);

  await forkMenu(page);
  await expectPageFitsTheScreen(page);
  // The bookmarks open from the badge by the fork's name.
  await page
    .locator('.exploration-header .title-group')
    .getByRole('button', { name: 'Bookmarks (1)' })
    .click();
  await expect(page.getByRole('list', { name: 'Bookmarks' })).toBeVisible();
  await expectPageFitsTheScreen(page);
});
