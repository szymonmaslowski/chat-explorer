import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { fakeRunner } from './coordinator-helpers';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

test('labels each message with who sent it: you, the factory or the coordinator', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const snapshot = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot;
  const forks = async () => (await snapshot()).forks;
  const [main] = await forks();
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'What about Redis?', newFork: true },
  });
  await deliverAndAnswer(request, explorationId, 'Redis works too.');
  const side = (await forks()).find((fork) => fork.parentForkId !== null)!;
  // The session answering the main fork asks to message the side fork, and the user approves.
  await request.post(`/api/internal/explorations/${explorationId}/requests`, {
    data: { shimId, tool: 'request_message', args: { forkId: side.id, text: 'Compare it.' } },
  });
  await detachFakeSession(request);
  await page.goto(`/e/${explorationId}/f/${main!.id}`);
  const card = page.locator('.request-card.waiting');
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();
  await expect(card).toHaveCount(0);
  await expect
    .poll(async () =>
      (await snapshot()).messages.some(
        (message) =>
          message.forkId === side.id &&
          message.role === 'user' &&
          message.content.startsWith('**From the main fork:**'),
      ),
    )
    .toBe(true);
  // A factory run that no runner holds yet ends at once when stopped, with its end message.
  await request.patch(`/api/forks/${main!.id}/coding`, { data: { coding: true } });
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'Build the cache.' },
  });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${main!.id}/input`, { leaseId: lease.leaseId });
  await runner.call(`forks/${main!.id}/turn/start`, { leaseId: lease.leaseId });
  await runner.tool(lease.toolsToken, 'start_factory', { task: 'Add a response cache.' });
  await runner.tool(lease.toolsToken, 'stop_factory', { reason: 'Not now.' });

  const { messages } = await snapshot();
  const author = (start: string) =>
    page.locator(
      `[data-message-id="${messages.find((message) => message.content.startsWith(start))!.id}"] header.role`,
    );

  await page.goto(`/e/${explorationId}/f/${main!.id}`);
  await expect(author('Build the cache.')).toContainText('You');
  await expect(author('**From the factory:**')).toContainText('Factory');
  await page.goto(`/e/${explorationId}/f/${side.id}`);
  await expect(author('**From the main fork:**')).toContainText('Coordinator');
});
