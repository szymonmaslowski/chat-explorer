import { expect, type APIRequestContext } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, longChat, test } from './helpers';

// A long main fork, and enough forks off it that the board is taller than the screen.
async function longChatWithForks(request: APIRequestContext, forkCount: number) {
  const { explorationId } = await longChat(request, 20);
  const snapshot = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot;
  const [main] = (await snapshot()).forks;
  await attachFakeSession(request, explorationId);
  for (let index = 1; index <= forkCount; index++) {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: main!.id, globalMessage: `Side question ${index}`, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Answered.');
  }
  await detachFakeSession(request);
  const { messages } = await snapshot();
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: {
      messageIds: messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.id),
    },
  });
  return { explorationId, main: main! };
}

for (const viewport of [
  { width: 1100, height: 400 },
  { width: 390, height: 700 },
]) {
  test.describe(`at ${viewport.width} px`, () => {
    test.use({ viewport, graphByDefault: false });

    test('going back from a fork to the board keeps the board where it was', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChatWithForks(request, 16);
      await page.goto(`/e/${explorationId}/map`);
      const card = page.locator('.board-card', { hasText: 'Question 1' }).first();
      await expect(card).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
      ).toBeGreaterThan(200);
      // The click would scroll a card out of view into it, so it is brought there first.
      await card.scrollIntoViewIfNeeded();
      const boardScroll = await page.evaluate(() => window.scrollY);

      await card.locator('.card-link').click();
      await expect(page.getByText('Answer 20.')).toBeVisible();
      await page.mouse.wheel(0, 100_000);
      await expect
        .poll(() =>
          page.evaluate(
            () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2,
          ),
        )
        .toBe(true);

      await page.goBack();
      await expect(card).toBeVisible();
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => window.scrollY)).toBe(boardScroll);
    });

    test('going back from a fork that is still settling keeps the board where it was', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChatWithForks(request, 16);
      await page.goto(`/e/${explorationId}/map`);
      const card = page.locator('.board-card', { hasText: 'Question 1' }).first();
      await card.scrollIntoViewIfNeeded();
      const boardScroll = await page.evaluate(() => window.scrollY);
      await card.locator('.card-link').click();
      // The fork opens at its end and holds it while its cards settle; going back ends the hold.
      await expect(page.getByText('Answer 20.')).toBeVisible();
      await page.goBack();
      await expect(card).toBeVisible();
      await page.waitForTimeout(1_000);
      expect(await page.evaluate(() => window.scrollY)).toBe(boardScroll);
    });
  });
}
