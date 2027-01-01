import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test('moves a message and the ones after it into a new fork', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const snapshot = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot;
  const [main] = (await snapshot()).forks;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main!.id, globalMessage: 'And the coding forks?' },
  });
  await deliverAndAnswer(request, explorationId, 'They run in Docker.');
  await detachFakeSession(request);
  await page.goto(`/e/${explorationId}`);

  const messages = page.locator('.message');
  const first = page.locator('.message.user').first();
  const second = page.locator('.message.user').last();
  const split = { name: 'Move from here into a new fork' };
  await expect(first.getByRole('button', split)).toHaveCount(0);
  await expect(
    messages.filter({ hasText: 'Use HTTP caching.' }).getByRole('button', split),
  ).toHaveCount(0);

  await second.getByRole('button', split).click();
  await second.getByRole('button', { name: 'Confirm' }).click();

  await expect(page).toHaveURL(/\/f\/\w+#m-/);
  await expect(page.locator('.message.shared')).toHaveCount(2);
  await expect(page.locator('.message:not(.shared)')).toHaveCount(2);
  const forks = (await snapshot()).forks;
  expect(forks).toHaveLength(2);
  expect(forks[1]).toMatchObject({ parentForkId: main!.id, summary: 'And the coding forks?' });

  await page.goto(`/e/${explorationId}`);
  await expect(messages).toHaveCount(2);
  await expect(page.getByText('They run in Docker.')).toHaveCount(0);
});

test("says a coding fork's workspace is copied, and about how much, before it splits", async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Build a cache');
  const runner = fakeRunner(request);
  // Each turn is claimed, answered and let go; the second reports the workspace's size.
  const turn = async (content: string, workspaceBytes?: number) => {
    const { lease } = await runner.call('claim', {
      runnerId: 'e2e-runner',
      explorationId,
      waitMs: 5_000,
    });
    const leaseId: string = lease.leaseId;
    await runner.call(`forks/${mainForkId}/input`, { leaseId });
    await answerAndEndTurn(request, runner, {
      explorationId,
      forkId: mainForkId,
      leaseId,
      content,
    });
    if (workspaceBytes !== undefined) {
      await runner.call(`forks/${mainForkId}/workspace-size`, { leaseId, bytes: workspaceBytes });
    }
    await runner.call(`forks/${mainForkId}/release`, { leaseId });
  };
  await turn('Sketched.');
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: mainForkId, globalMessage: 'And the tests?' },
  });
  await turn('Tested.', 5 * 1024 ** 2);
  await request.patch(`/api/forks/${mainForkId}/coding`, { data: { coding: true } });
  await page.goto(`/e/${explorationId}`);

  const second = page.locator('.message.user').last();
  await second.getByRole('button', { name: 'Move from here into a new fork' }).click();

  await expect(
    second.getByRole('button', {
      name: /^Confirm: its workspace is copied, about 5 MB, as of .+/,
    }),
  ).toBeVisible();
});
