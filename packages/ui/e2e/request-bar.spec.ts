import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

// A message taller than the screen, with Claude's cards waiting after it: one per turn, since
// requests of one turn share a card.
async function longChatWithCard(request: APIRequestContext, cards = 1) {
  const paragraphs = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}.`);
  const { explorationId, mainForkId } = await newChat(request, paragraphs.join('\n\n'));
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const { messages } = await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  for (let card = 1; card <= cards; card++) {
    if (card > 1) {
      await runner.call(`forks/${mainForkId}/answer`, {
        leaseId: lease.leaseId,
        content: `Answer ${card - 1}.`,
        seenUpTo: messages.at(-1).id,
      });
    }
    await runner.tool(lease.toolsToken, 'request_fork', {
      title: `Research ${card}`,
      brief: 'Look it up.',
    });
  }
  return { explorationId, mainForkId };
}

// The long message opens folded, so it takes room only once shown.
async function open(page: Page, explorationId: string, mainForkId: string) {
  await page.goto(`/e/${explorationId}/f/${mainForkId}?view=thread`);
  await page.getByRole('button', { name: 'Show the message' }).click();
  await expect(page.getByText('Paragraph 60.')).toBeAttached();
}

const scrollToTop = (page: Page) => page.evaluate(() => window.scrollTo(0, 0));

test('shows the waiting bar only while the cards are out of view', async ({ page, request }) => {
  const { explorationId, mainForkId } = await longChatWithCard(request);
  await open(page, explorationId, mainForkId);
  const card = page.locator('.request-card.waiting');
  const bar = page.locator('.request-bar');

  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport();
  await expect(bar).toHaveCount(0);

  await scrollToTop(page);
  await expect(bar).toContainText('1 request waiting');
  // Hiding and showing the bar must not feed back into itself.
  await page.waitForTimeout(500);
  await expect(bar).toBeVisible();

  await bar.getByRole('button', { name: '1 request waiting' }).click();
  await expect(card).toBeInViewport();
  await expect(bar).toHaveCount(0);
});

test('shows the waiting bar until every waiting card is in view', async ({ page, request }) => {
  const { explorationId, mainForkId } = await longChatWithCard(request, 2);
  await open(page, explorationId, mainForkId);
  const cards = page.locator('.request-card.waiting');
  await expect(cards).toHaveCount(2);
  const bar = page.locator('.request-bar');

  // The first card on screen, the second just under the top of the reply box.
  await page.evaluate(() => {
    const second = document.querySelectorAll<HTMLElement>('.request-card.waiting')[1]!;
    const replyTop = document.querySelector('[data-dock] .reply-bar')!.getBoundingClientRect().top;
    window.scrollBy(0, second.getBoundingClientRect().top - replyTop - 5);
  });
  await expect(cards.first()).toBeInViewport();
  await expect(bar).toContainText('2 requests waiting');

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(bar).toHaveCount(0);
  const second = cards.nth(1);
  await second.getByRole('button', { name: 'Reject' }).click();
  await second.getByRole('button', { name: 'Sure?' }).click();
  await expect(cards).toHaveCount(1);
  await expect(bar).toHaveCount(0);

  await scrollToTop(page);
  await expect(bar).toContainText('1 request waiting');
});

test('keeps the waiting bar low', async ({ page, request }) => {
  const { explorationId, mainForkId } = await longChatWithCard(request);
  await open(page, explorationId, mainForkId);
  await scrollToTop(page);
  const bar = page.locator('.request-bar');
  await expect(bar).toBeVisible();
  expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(30);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('keeps the waiting bar low', async ({ page, request }) => {
    const { explorationId, mainForkId } = await longChatWithCard(request);
    await open(page, explorationId, mainForkId);
    await scrollToTop(page);
    const bar = page.locator('.request-bar');
    await expect(bar).toBeVisible();
    expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(36);
  });
});

test('never shows the waiting bar in Display all', async ({ page, request }) => {
  const { explorationId, mainForkId } = await longChatWithCard(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: message.id,
      viewForkId: message.forkId,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'About the whole message',
    },
  });
  await open(page, explorationId, mainForkId);
  await scrollToTop(page);
  const bar = page.locator('.request-bar');
  await expect(bar).toBeVisible();

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  await expect(page.getByRole('button', { name: 'Show text' })).toBeVisible();
  await expect(bar).toHaveCount(0);
  await scrollToTop(page);
  await page.waitForTimeout(300);
  await expect(bar).toHaveCount(0);

  await page.getByRole('button', { name: 'Show text' }).click();
  await scrollToTop(page);
  await expect(bar).toBeVisible();
});
