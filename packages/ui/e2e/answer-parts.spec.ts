import { expect } from '@playwright/test';
import { fakeRunner, newChat } from './coordinator-helpers';
import { clickQuotedText, test } from './helpers';

test('grows one answer live as the runner sends parts, keeping a comment on the first part in place', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Two things about caching');
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.call(`forks/${mainForkId}/turn/start`, { leaseId: lease.leaseId });
  const firstPart = 'The first part is about cache keys.';
  await runner.tool(lease.toolsToken, 'add_part', { text: firstPart });
  // The page's clock stands still, so the answer isn't marked read, which would cut it.
  await page.clock.install();
  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('article.message.assistant');
  await expect(answer).toHaveCount(1);
  const messageId = (await answer.getAttribute('data-message-id'))!;
  const quote = 'cache keys';
  const startOffset = firstPart.indexOf(quote);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId,
      viewForkId: mainForkId,
      quote,
      startOffset,
      endOffset: startOffset + quote.length,
      body: 'Why these?',
    },
  });
  await clickQuotedText(page, quote);
  const card = answer.locator('.comment-card', { hasText: 'Why these?' });
  await expect(card).toBeVisible();

  await runner.tool(lease.toolsToken, 'add_part', { text: 'The second part is about expiry.' });

  await expect(answer).toHaveCount(1);
  const paragraphs = answer.locator('.content > p');
  await expect(paragraphs).toHaveCount(2);
  await expect(paragraphs.last()).toHaveText('The second part is about expiry.');
  // The card still follows the words it quotes, in the first part.
  await expect(
    paragraphs.first().locator('.comment-card', { hasText: 'Why these?' }),
  ).toBeVisible();
  await runner.call(`forks/${mainForkId}/release`, { leaseId: lease.leaseId });
});
