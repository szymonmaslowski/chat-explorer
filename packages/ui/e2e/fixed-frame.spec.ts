import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import {
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  longChat,
  pageDistanceFromEnd,
  pageScrollTop,
  scrollPageTo,
  test,
} from './helpers';

// A long main fork with one fork off its last answer.
async function longChatWithFork(request: APIRequestContext) {
  const { explorationId } = await longChat(request, 15);
  const snapshot = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot;
  const [main] = (await snapshot()).forks;
  await attachFakeSession(request, explorationId);
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'A side question', newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'Answered.');
  await detachFakeSession(request);
  const { messages } = await snapshot();
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: {
      messageIds: messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.id),
    },
  });
  return explorationId;
}

// The page's own header, not the map's beside it.
const header = (page: Page) => page.locator('.exploration-header:not(.in-column)');
const replyBox = (page: Page) => page.locator('[data-dock] .reply-bar');
const box = async (locator: Locator) => {
  const { x, y, width, height } = (await locator.boundingBox())!;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
};

// The settings button sits with the fork's buttons, or in their menu on a narrow header.
async function toggleSettings(page: Page) {
  const button = header(page).getByRole('button', { name: 'Chat settings', exact: true });
  if (await button.isVisible()) return button.click();
  await header(page).getByRole('button', { name: 'Fork actions' }).click();
  await page
    .getByRole('menu', { name: 'Fork actions' })
    .getByRole('menuitem', { name: /chat settings/i })
    .click();
}

for (const viewport of [
  // The map beside the fork, with a main column wider than the settings' own column.
  { width: 1590, height: 900 },
  { width: 1100, height: 700 },
  { width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.width} px`, () => {
    test.use({ viewport });

    test('scrolls only the messages, between the header and the reply box', async ({
      page,
      request,
    }) => {
      const explorationId = await longChatWithFork(request);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 15.')).toBeInViewport();
      const headerAtEnd = await box(header(page));
      const replyAtEnd = await box(replyBox(page));

      // The wheel over the messages, as a reader scrolls up.
      await page.locator('.conversation').hover();
      await page.mouse.wheel(0, -1_500);
      await expect.poll(() => page.getByText('Answer 15.').isVisible()).toBe(true);
      await expect(page.getByText('Answer 15.')).not.toBeInViewport();
      expect(await box(header(page))).toEqual(headerAtEnd);
      expect(await box(replyBox(page))).toEqual(replyAtEnd);
      // The window itself never scrolls: the messages scroll in their own area.
      expect(await page.evaluate(() => document.documentElement.scrollTop)).toBe(0);
      expect(await pageScrollTop(page)).toBeGreaterThan(0);
    });

    test('keeps the end of the fork in view as the reply box grows', async ({ page, request }) => {
      const explorationId = await longChatWithFork(request);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 15.')).toBeInViewport();
      await scrollPageTo(page, 'end');
      await expect.poll(() => pageDistanceFromEnd(page)).toBeLessThan(2);
      await page.getByPlaceholder('Reply to Claude').fill('one\ntwo\nthree\nfour\nfive\nsix');
      await page.waitForTimeout(300);
      expect(await pageDistanceFromEnd(page)).toBeLessThan(2);
    });

    test('opens the Brief at its top when switching from the end of the Thread', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChat(request, 15);
      const { forks } = (await (
        await request.get(`/api/explorations/${explorationId}`)
      ).json()) as Snapshot;
      await attachFakeSession(request, explorationId);
      await request.post(`/api/explorations/${explorationId}/submit`, {
        data: { forkId: forks[0]!.id, globalMessage: 'And a Brief?' },
      });
      const lines = Array.from({ length: 40 }, (_, index) => `Brief line ${index + 1}.`);
      await deliverAndAnswer(
        request,
        explorationId,
        `Done.\n\n<brief>\n${lines.join('\n\n')}\n</brief>`,
      );
      await detachFakeSession(request);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 15.')).toBeAttached();
      await scrollPageTo(page, 'end');
      await header(page).getByRole('button', { name: 'Show the Brief' }).click();
      const brief = page.getByRole('region', { name: 'Brief' });
      await expect(brief).toContainText('Brief line 40.');
      await expect(brief.getByText('Brief line 1.', { exact: true })).toBeInViewport();
      expect(await pageScrollTop(page)).toBe(0);
    });

    test('keeps the header in place across the Brief, the settings and another fork', async ({
      page,
      request,
    }) => {
      const explorationId = await longChatWithFork(request);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 15.')).toBeInViewport();
      const atStart = await box(header(page));
      const headerNotes = header(page).getByRole('link', { name: 'Notes', exact: true });
      const notesOnFork = await headerNotes.count();

      await header(page).getByRole('button', { name: 'Show the Brief' }).click();
      await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
      expect(await box(header(page)), 'on the Brief').toEqual(atStart);
      // The Brief opens at its top, not where the Thread was.
      expect(await pageScrollTop(page)).toBe(0);

      await header(page).getByRole('button', { name: 'Show the Thread' }).click();
      await expect(page.getByText('Answer 15.')).toBeInViewport();
      expect(await box(header(page)), 'back on the Thread').toEqual(atStart);

      await toggleSettings(page);
      await expect(page).toHaveURL(/\/settings$/);
      await expect(page.locator('.settings-view')).toBeVisible();
      expect(await box(header(page)), 'on the settings').toEqual(atStart);
      // Beside the map, Notes is the map's link, as on the fork's page.
      await expect(headerNotes).toHaveCount(notesOnFork);

      await toggleSettings(page);
      await expect(page.getByText('Answer 15.')).toBeInViewport();
      expect(await box(header(page)), 'back from the settings').toEqual(atStart);

      await scrollPageTo(page, 'end');
      await page.locator('.reply-fork', { hasText: 'A side question' }).click();
      await expect(page.locator('.fork-title')).toHaveText('A side question');
      // Only its height differs: the main fork has no path above its title, and this one has.
      const { height: _height, ...placeAtStart } = atStart;
      expect(await box(header(page)), 'on another fork').toMatchObject(placeAtStart);
    });
  });
}
