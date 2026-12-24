import { expect, type APIRequestContext } from '@playwright/test';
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
      // The wheel over the messages, which scroll on their own between the header and the reply box.
      await page.locator('[data-scroll-area]').hover();
      await page.mouse.wheel(0, 100_000);
      await expect.poll(() => pageDistanceFromEnd(page)).toBeLessThan(2);

      await page.goBack();
      await expect(card).toBeVisible();
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => window.scrollY)).toBe(boardScroll);
    });

    test('going back to a fork after a full page load finds the place it was left at', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChat(request, 20);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 20.')).toBeAttached();
      await page.locator('.conversation').hover();
      await page.mouse.wheel(0, -1);
      await scrollPageTo(page, 700);
      await expect.poll(async () => Math.abs((await pageScrollTop(page)) - 700)).toBeLessThan(2);

      // A reload in between, on the next page.
      await page.getByRole('link', { name: 'Chat', exact: true }).click();
      await expect(page).toHaveURL(/\/map/);
      await page.reload();
      await page.goBack();
      await expect(page.getByText('Answer 20.')).toBeAttached();
      await expect.poll(async () => Math.abs((await pageScrollTop(page)) - 700)).toBeLessThan(2);

      // A page outside the app in between.
      await page.getByRole('link', { name: 'Chat', exact: true }).click();
      await expect(page).toHaveURL(/\/map/);
      await page.goto('about:blank');
      await page.goBack();
      await expect(page).toHaveURL(/\/map/);
      await page.goBack();
      await expect(page.getByText('Answer 20.')).toBeAttached();
      await expect.poll(async () => Math.abs((await pageScrollTop(page)) - 700)).toBeLessThan(2);
    });

    test('a new page forgets the places of the pages Forward can no longer reach', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChat(request, 3);
      const storedEntries = () =>
        page.evaluate(() =>
          Object.keys(JSON.parse(sessionStorage.getItem('chat-explorer:scroll-tops') ?? '{}'))
            .map(Number)
            .sort((first, second) => first - second),
        );
      const position = () => page.evaluate(() => history.state.position as number);
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 3.')).toBeAttached();
      const forkEntry = await position();
      await page.getByRole('link', { name: 'Chat', exact: true }).click();
      await expect(page).toHaveURL(/\/map/);
      await page.getByRole('link', { name: 'Notes', exact: true }).click();
      await expect(page).toHaveURL(/\/notes/);
      await page.goBack();
      await page.goBack();
      await expect(page.getByText('Answer 3.')).toBeAttached();
      expect(await storedEntries()).toContain(forkEntry + 2);

      // A new page in place of the board: the notes page after it can no longer come back.
      await page.getByRole('link', { name: 'Chat', exact: true }).click();
      await expect(page).toHaveURL(/\/map/);
      expect(await position()).toBe(forkEntry + 1);
      expect(Math.max(...(await storedEntries()))).toBeLessThanOrEqual(forkEntry);
    });

    test('going forward after a reload finds the place of the newest page', async ({
      page,
      request,
    }) => {
      const { explorationId } = await longChat(request, 20);
      await page.goto(`/e/${explorationId}/map`);
      await page.locator('.board-card .card-link').first().click();
      await expect(page.getByText('Answer 20.')).toBeAttached();
      await page.locator('.conversation').hover();
      await page.mouse.wheel(0, -1);
      await scrollPageTo(page, 700);
      await expect.poll(() => pageScrollTop(page)).toBe(700);

      // The fork is the newest page: after a reload, the router has no place for it.
      await page.goBack();
      await expect(page).toHaveURL(/\/map/);
      await page.reload();
      await page.goForward();
      await expect(page.getByText('Answer 20.')).toBeAttached();
      await expect.poll(async () => Math.abs((await pageScrollTop(page)) - 700)).toBeLessThan(2);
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

    test('after Confirm, the page goes straight to the end, where the message is', async ({
      page,
      request,
    }) => {
      const { explorationId, messages } = await longChat(request, 20);
      const last = messages.at(-1)!;
      const { forks } = (await (
        await request.get(`/api/explorations/${explorationId}`)
      ).json()) as Snapshot;
      await request.post(`/api/explorations/${explorationId}/comments`, {
        data: {
          messageId: last.id,
          viewForkId: forks[0]!.id,
          quote: '',
          startOffset: 0,
          endOffset: 0,
          body: 'A draft to review',
        },
      });
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 20.')).toBeVisible();
      await page.getByPlaceholder('Reply to Claude').fill('My next question');
      await page.getByRole('button', { name: 'Submit' }).click();
      const review = page.getByRole('region', { name: 'Review before sending' });
      await expect(review.locator('.confirm')).toHaveText('Confirm');

      // Where the conversation sits on every frame once the review is gone: it must never show
      // anything but its end, not a ride down from the top.
      await page.evaluate(() => {
        const distances: number[] = [];
        Object.assign(window, { distancesFromEnd: distances });
        const sample = () => {
          const scroller = document.querySelector('[data-scroll-area]');
          if (scroller && !document.querySelector('.submit-review')) {
            distances.push(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await review.getByRole('button', { name: 'Confirm' }).click();
      await expect(page.locator('.queued-submission')).toBeInViewport();
      await page.waitForTimeout(1_500);
      const distances = await page.evaluate(
        () => (window as unknown as { distancesFromEnd: number[] }).distancesFromEnd,
      );
      expect(distances.length).toBeGreaterThan(0);
      expect(Math.max(...distances)).toBeLessThan(2);
    });

    test('a link to a comment keeps it in place while the page above it still grows', async ({
      page,
      request,
    }) => {
      const { explorationId, messages } = await longChat(request, 20);
      const early = messages.find((message) => message.content.startsWith('Answer 12.'))!;
      const { forks } = (await (
        await request.get(`/api/explorations/${explorationId}`)
      ).json()) as Snapshot;
      const { id: commentId } = await (
        await request.post(`/api/explorations/${explorationId}/comments`, {
          data: {
            messageId: early.id,
            viewForkId: forks[0]!.id,
            quote: '',
            startOffset: 0,
            endOffset: 0,
            body: 'A comment to link to',
          },
        })
      ).json();
      await page.goto(`/e/${explorationId}`);
      await expect(page.getByText('Answer 20.')).toBeVisible();
      await page.evaluate((hash) => {
        const link = Object.assign(document.createElement('a'), { href: hash, textContent: 'go' });
        document.body.append(link);
        link.click();
      }, `#c-${commentId}`);
      const card = page.locator(`.comment-card[data-comment-id="${commentId}"]`);
      await expect(card).toBeInViewport();
      // The link's hash is cleared at once, so the same link works again.
      await expect.poll(() => page.evaluate(() => location.hash)).toBe('');
      await page.waitForTimeout(200);
      const before = (await card.boundingBox())!.y;
      // As a late image or card would, something above the comment grows.
      await page.evaluate(() => {
        const spacer = Object.assign(document.createElement('div'), { className: 'late-spacer' });
        spacer.style.height = '600px';
        document.querySelector('.conversation')!.prepend(spacer);
      });
      await page.waitForTimeout(300);
      expect(Math.abs((await card.boundingBox())!.y - before)).toBeLessThan(2);
    });
  });
}
