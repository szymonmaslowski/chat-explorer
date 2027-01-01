import { expect } from '@playwright/test';
import { newChat } from './coordinator-helpers';
import { attachFakeSession, awaitFeedback, detachFakeSession, shimId, test } from './helpers';

test('says the terminal is not listening under a queued message, and never once it received the message', async ({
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
  // The terminal received the message, so a long turn on it never counts as not listening.
  await page.clock.runFor(120_000);
  await expect(line).toHaveCount(0);
  const [fork] = feedback.forks;
  await request.post(`/api/internal/forks/${fork.forkId}/messages`, {
    data: { shimId, inReplyTo: fork.inReplyTo, content: 'Started it.' },
  });
  await detachFakeSession(request);
});
