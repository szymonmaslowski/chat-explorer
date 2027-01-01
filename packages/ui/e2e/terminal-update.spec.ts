import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { fakeRunner, newChat } from './coordinator-helpers';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

test("shows an update the terminal posts live labelled Update, as the agent's newest answer", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start a timer' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Started a timer.');
  const { forks } = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  await page.goto(`/e/${explorationId}/f/${forks[0]!.id}`);
  await expect(page.locator('article.message.assistant')).toHaveCount(1);

  const posted = await request.post(`/api/internal/forks/${forks[0]!.id}/messages`, {
    data: { shimId, kind: 'update', content: 'The timer is done.' },
  });
  const { messageId } = await posted.json();

  const update = page.locator(`[data-message-id="${messageId}"]`);
  await expect(update.locator('header.role')).toContainText('Update');
  await expect(update.locator('header.role')).not.toContainText('Claude');
  await expect(update.locator('.answer-index')).toHaveText('[0]');
  await expect(
    page.locator('article.message.assistant').first().locator('.answer-index'),
  ).toHaveText('[-1]');
  await expect(update.getByRole('button', { name: 'Copy the answer' })).toBeVisible();
  await detachFakeSession(request);
});

test('keeps the running step of a turn that an update came in the middle of', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Wait for the PR checks');
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/activity`, {
    leaseId: lease.leaseId,
    afterMessageId: messages[0].id,
    kind: 'tool',
    text: 'Running gh pr checks --watch',
  });
  await page.goto(`/e/${explorationId}`);
  const current = page.locator('.activity-group .current-step');
  await expect(current.locator('.current-text')).toHaveText('Running gh pr checks --watch');

  await attachFakeSession(request, explorationId);
  await request.post(`/api/internal/forks/${mainForkId}/messages`, {
    data: { shimId, kind: 'update', content: 'A timer went off.' },
  });

  await expect(page.getByText('A timer went off.')).toBeVisible();
  await expect(current.locator('.current-text')).toHaveText('Running gh pr checks --watch');
  await detachFakeSession(request);
  await runner.call(`${fork}/release`, { leaseId: lease.leaseId });
});
