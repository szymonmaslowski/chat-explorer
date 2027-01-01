import { expect } from '@playwright/test';
import { fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

test('shows a background task in the fork, warns once it runs long, and offers to ask about it or snooze', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Watch the tests');
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  const report = (minutesAgo: number) =>
    runner.call(`forks/${mainForkId}/background-tasks`, {
      leaseId: lease.leaseId,
      tasks: [
        { id: 'b1', command: 'pnpm test --watch', startedAt: Date.now() - minutesAgo * 60_000 },
      ],
    });
  await report(5);
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const tasks = page.locator('.background-tasks');
  await expect(tasks).toContainText(/Background task running: pnpm test --watch for (4|5) min/);
  const warning = tasks.locator('.task-warning');
  await expect(warning).toHaveCount(0);

  await report(20);

  await expect(warning).toContainText(
    /A background task has run for (19|20) min: pnpm test --watch/,
  );
  await warning.getByRole('button', { name: 'Ask Claude' }).click();
  await expect(page.getByPlaceholder('Reply to Claude')).toHaveValue(
    'What is the background task doing, and does it still need to run?',
  );
  await page.goto('/');
  const chat = page.locator('.exploration').filter({ hasText: explorationId });
  await expect(chat.locator('.task-mark')).toHaveText('Background task running long');
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  await warning.getByRole('button', { name: 'Snooze for an hour' }).click();
  await expect(warning).toHaveCount(0);
  await expect(tasks).toContainText('Background task running');
  await runner.call(`forks/${mainForkId}/release`, { leaseId: lease.leaseId });
});
