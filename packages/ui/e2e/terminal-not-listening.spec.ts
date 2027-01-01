import { expect } from '@playwright/test';
import { newChat } from './coordinator-helpers';
import { attachFakeSession, awaitFeedback, detachFakeSession, shimId, test } from './helpers';

test('says the terminal is not listening under a message that waits for it, until it listens again', async ({
  page,
  request,
}) => {
  const { explorationId } = await newChat(request, 'Start a timer');
  await attachFakeSession(request, explorationId);
  // This device's clock runs 2 min ahead, as if the message had waited that long.
  await page.clock.install({ time: Date.now() + 120_000 });
  await page.goto(`/e/${explorationId}`);
  const line = page.locator('.terminal-not-listening');
  await expect(line).toHaveText('Terminal not listening: your message has waited 2 min');

  const feedback = await awaitFeedback(request, explorationId);
  await page.clock.setSystemTime(Date.now());
  await page.clock.runFor(10_000);

  await expect(line).toHaveCount(0);
  // Taken up but still unanswered after a minute, the message waits again; its answer ends that.
  await page.clock.runFor(60_000);
  await expect(line).toBeVisible();
  const [fork] = feedback.forks;
  await request.post(`/api/internal/forks/${fork.forkId}/messages`, {
    data: { shimId, inReplyTo: fork.inReplyTo, content: 'Started it.' },
  });
  await expect(line).toHaveCount(0);
  await detachFakeSession(request);
});
