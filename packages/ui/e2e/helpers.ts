import {
  test as base,
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
} from '@playwright/test';

// The page shows a change before the daemon has it. Each test waits until its changes are sent,
// so the next one starts from what the daemon really holds.
export const test = base.extend<{
  sentChanges: void;
  allowedByPolicy: void;
  // The map opens as the board of forks. Most tests are about the graph, so they start there, as if
  // the reader had picked it; a test about the default turns this off.
  graphByDefault: boolean;
  graphChosen: void;
}>({
  graphByDefault: [true, { option: true }],
  graphChosen: [
    async ({ page, graphByDefault }, use) => {
      if (graphByDefault) {
        await page.addInitScript(() => {
          const read = Storage.prototype.getItem;
          Storage.prototype.getItem = function (key: string) {
            const stored = read.call(this, key);
            return stored === null && key.startsWith('chat-explorer.map-view.') ? 'graph' : stored;
          };
        });
      }
      await use();
    },
    { auto: true },
  ],
  // Whatever a test does, the Content-Security-Policy must not have to block anything.
  allowedByPolicy: [
    async ({ page }, use) => {
      const blocked: string[] = [];
      page.on('console', (message) => {
        if (message.text().includes('Content Security Policy')) blocked.push(message.text());
      });
      await use();
      expect(blocked).toEqual([]);
    },
    { auto: true },
  ],
  sentChanges: [
    async ({ page }, use) => {
      await use();
      await expect
        .poll(() =>
          unsentChanges(page)
            .then((changes) => changes.length)
            .catch(() => 0),
        )
        .toBe(0);
    },
    { auto: true },
  ],
});

// The kinds of change the page holds in its outbox, oldest first. A test checks here that a change
// made offline is kept on the device, rather than that the daemon lacks it: the browser's offline
// emulation lets a request the page starts while it unloads through, such as one sent as it
// reloads, so the daemon may have it while the page still counts it as unsent.
export async function unsentChanges(page: Page) {
  return page.evaluate(() =>
    (
      JSON.parse(localStorage.getItem('chat-explorer.outbox') ?? '{"queue":[]}').queue as {
        change: { type: string };
      }[]
    ).map((queued) => queued.change.type),
  );
}

export async function openSeededExploration(page: Page) {
  const explorations: { id: string; title: string }[] = await (
    await page.request.get('/api/explorations')
  ).json();
  const seeded = explorations.find((exploration) => exploration.title === 'Caching API responses')!;
  await page.goto(`/e/${seeded.id}`);
  await expect(page.locator('.message').first()).toBeVisible();
  return seeded.id;
}

// Quoted comments open with a tap or a click on the text they quote.
export async function tapQuotedText(page: Page, quote: string) {
  const point = await quotedTextPoint(page, quote);
  await page.touchscreen.tap(point.x, point.y);
}

export async function clickQuotedText(page: Page, quote: string) {
  const point = await quotedTextPoint(page, quote);
  await page.mouse.click(point.x, point.y);
}

// The point is measured once the page stops moving: a smooth scroll still under way, such as to a
// queued submit, would carry the text away from it before the click.
async function quotedTextPoint(page: Page, quote: string) {
  await page.waitForFunction((text) => document.body.innerText.includes(text), quote);
  return page.evaluate(async (text) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const at = node.data.indexOf(text);
      if (at === -1 || node.parentElement?.closest('[data-inserted]')) continue;
      const range = document.createRange();
      range.setStart(node, at + 2);
      range.setEnd(node, at + 3);
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      let box = range.getBoundingClientRect();
      for (let stillFrames = 0; stillFrames < 3;) {
        node.parentElement!.scrollIntoView({ block: 'center' });
        await nextFrame();
        const moved = range.getBoundingClientRect();
        stillFrames = moved.top === box.top ? stillFrames + 1 : 0;
        box = moved;
      }
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    }
    throw new Error(`"${text}" not found`);
  }, quote);
}

export const seededDraftQuote = 'store a version number per entity';

export async function chooseCommentType(scope: Page | Locator, label: 'Comment' | 'Fork' | 'Note') {
  await scope.getByRole('button', { name: /^Type:/ }).click();
  await scope.getByRole('menuitemradio', { name: label }).click();
  await expect(scope.getByRole('menuitemradio')).toHaveCount(0);
  await expect(scope.getByRole('button', { name: `Type: ${label}` })).toBeVisible();
}

export const shimId = 'e2e-shim';

// Stands in for Claude: attaches like the MCP shim does, takes the queued feedback and answers.
export async function attachFakeSession(request: APIRequestContext, explorationId: string) {
  await request.post(`/api/internal/explorations/${explorationId}/attach`, {
    data: { shimId, sessionId: 'e2e-session', takeover: true },
  });
}

// The fake terminal's await_feedback. Like a terminal that leaves its Brief asks unanswered, it
// passes over a result that holds nothing but them: they come at once after an answer with no Brief.
// Each answer is asked about once, so a few in a row means the asks repeat, which fails at once.
const maxBriefAskSkips = 3;

export async function awaitFeedback(request: APIRequestContext, explorationId: string) {
  for (let skips = 0; ; skips += 1) {
    const feedback = await (
      await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
        data: { shimId, waitMs: 1_000 },
      })
    ).json();
    const onlyBriefAsks =
      feedback.status === 'feedback' &&
      feedback.forks.length === 0 &&
      feedback.notesNeedingTopic.length === 0;
    if (!onlyBriefAsks) return feedback;
    if (skips === maxBriefAskSkips) {
      const forkIds = feedback.briefAsks.map((ask: { forkId: string }) => ask.forkId);
      throw new Error(`Brief asks kept coming: ${forkIds.join(', ')}`);
    }
  }
}

export async function deliverAndAnswer(
  request: APIRequestContext,
  explorationId: string,
  answer: string,
) {
  const feedback = await awaitFeedback(request, explorationId);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const tip = snapshot.messages.at(-1);
  await request.post(`/api/internal/forks/${tip.forkId}/messages`, {
    data: { shimId, inReplyTo: tip.id, content: answer },
  });
  return feedback;
}

export const detachFakeSession = (request: APIRequestContext) =>
  request.post('/api/internal/detach', { data: { shimId } });

// The reply box is saved on the daemon, so a test that types into a shared chat empties it again.
export async function clearReply(page: Page) {
  const saved = page.waitForResponse(
    (response) => response.url().endsWith('/reply-draft') && response.request().method() === 'PUT',
  );
  await page.getByPlaceholder('Reply to Claude').fill('');
  await saved;
}

export async function answeredChat(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Caching keeps a copy of a response nearby.');
  await detachFakeSession(request);
  return explorationId as string;
}

// A fork of 2 × rounds messages, each answer a few paragraphs long.
export async function longChat(request: APIRequestContext, rounds: number) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Question 1' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const answer = (round: number) =>
    [`Answer ${round}.`, 'More about it.', 'And the end of it.'].join('\n\n');
  await deliverAndAnswer(request, explorationId, answer(1));
  const { forks } = await (await request.get(`/api/explorations/${explorationId}`)).json();
  for (let round = 2; round <= rounds; round++) {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: forks[0].id, globalMessage: `Question ${round}` },
    });
    await deliverAndAnswer(request, explorationId, answer(round));
  }
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const messages: { id: string; role: string; content: string }[] = snapshot.messages;
  // Read, so the fork opens at its end and not at its first unread answer.
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: {
      messageIds: messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.id),
    },
  });
  return { explorationId, messages };
}

// Selects the first word of the answer, as a reader dragging over it would.
export async function selectAnswer(page: Page, paragraphIndex = 0) {
  await page
    .locator('.message.assistant .content p')
    .nth(paragraphIndex)
    .evaluate((paragraph) => {
      const range = document.createRange();
      range.setStart(paragraph.firstChild!, 0);
      range.setEnd(paragraph.firstChild!, 7);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
}

// A fork's page keeps the fork's own actions in one menu by its name.
export async function forkMenu(page: Page) {
  const menu = page.getByRole('menu', { name: 'Fork actions' });
  if (!(await menu.isVisible())) {
    await page.locator('.exploration-header').getByRole('button', { name: 'Fork actions' }).click();
  }
  await expect(menu).toBeVisible();
  return menu;
}

// From a fork's Brief, the toggle goes to its conversation.
export async function showThread(page: Page) {
  await page
    .locator('.exploration-header')
    .getByRole('button', { name: 'Show the Thread' })
    .click();
  await expect(page).toHaveURL(/[?&]view=thread/);
}

// A fork's page and the settings scroll their own area between the header and the reply box;
// other pages scroll the window.
export const pageScrollTop = (page: Page) =>
  page.evaluate(
    () => (document.querySelector('[data-scroll-area]') ?? document.documentElement).scrollTop,
  );

export const scrollPageTo = (page: Page, top: number | 'end') =>
  page.evaluate((target) => {
    const scroller = document.querySelector('[data-scroll-area]') ?? document.documentElement;
    scroller.scrollTo(0, target === 'end' ? scroller.scrollHeight : target);
  }, top);

// How far the page is from the end of what it scrolls.
export const pageDistanceFromEnd = (page: Page) =>
  page.evaluate(() => {
    const scroller = document.querySelector('[data-scroll-area]') ?? document.documentElement;
    return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  });
