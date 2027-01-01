import { expect, type APIRequestContext } from '@playwright/test';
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
  const current = page.locator('.step-transcript .current-step');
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

// A chat whose answer the reader has read, then the updates the terminal posted after it, with the
// ones at `readIndexes` read too.
async function chatWithUpdates(
  request: APIRequestContext,
  contents: string[],
  readIndexes: number[] = [],
) {
  const { explorationId, mainForkId } = await newChat(request, 'Watch the build');
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Watching it.');
  const { messages } = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const answerId = messages.at(-1)!.id;
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: { messageIds: [answerId] },
  });
  const updateIds: string[] = [];
  for (const [index, content] of contents.entries()) {
    const posted = await request.post(`/api/internal/forks/${mainForkId}/messages`, {
      data: { shimId, kind: 'update', content },
    });
    updateIds.push((await posted.json()).messageId);
    if (readIndexes.includes(index)) {
      await request.post(`/api/explorations/${explorationId}/read`, {
        data: { messageIds: [updateIds.at(-1)] },
      });
    }
  }
  await detachFakeSession(request);
  return { explorationId, mainForkId, answerId, updateIds };
}

test('folds a run of unread updates into one line, unread until opened, then shows them as numbered', async ({
  page,
  request,
}) => {
  const { explorationId, answerId, updateIds } = await chatWithUpdates(request, [
    'Build started.',
    'Tests passed.',
    'Deploy done.',
  ]);
  const message = (id: string) => page.locator(`[data-message-id="${id}"]`);
  await page.clock.install();
  await page.goto(`/e/${explorationId}`);
  const group = page.locator('.update-group');
  await expect(group).toHaveText('3 updates');
  await expect(page.locator('article.message.update')).toHaveCount(0);
  await page.clock.runFor(5_000);
  await expect(group).toHaveAttribute('data-unread');

  await group.getByRole('button', { name: '3 updates' }).click();

  await expect(group).toHaveCount(0);
  await expect(page.locator('article.message.update header.role')).toContainText([
    'Update',
    'Update',
    'Update',
  ]);
  await expect(message(answerId).locator('.answer-index')).toHaveText('[-3]');
  await expect(message(updateIds[2]!).locator('.answer-index')).toHaveText('[0]');
  // Part of the run read, it stays open, and the rest of it is marked read as it is seen.
  await message(updateIds[0]!).getByRole('button', { name: 'Mark read up to here' }).click();
  await expect(message(updateIds[0]!)).not.toHaveAttribute('data-unread');
  await expect(page.locator('article.message.update')).toHaveCount(3);
  await page.clock.runFor(3_500);
  await expect(message(updateIds[1]!)).not.toHaveAttribute('data-unread');
});

test('keeps a read update out of the run it would join, shown as an update of its own', async ({
  page,
  request,
}) => {
  const { explorationId, updateIds } = await chatWithUpdates(
    request,
    ['Build started.', 'Tests passed.', 'Deploy done.'],
    [0],
  );

  await page.goto(`/e/${explorationId}`);

  await expect(page.locator('.update-group')).toHaveText('2 updates');
  await expect(page.locator('article.message.update')).toHaveCount(1);
  await expect(page.locator(`[data-message-id="${updateIds[0]}"] header.role`)).toContainText(
    'Update',
  );
});

test('opens a folded run for a link to one of its updates', async ({ page, request }) => {
  const { explorationId, mainForkId, updateIds } = await chatWithUpdates(request, [
    'Build started.',
    'Tests passed.',
  ]);

  await page.goto(`/e/${explorationId}/f/${mainForkId}#m-${updateIds[0]}`);

  await expect(page.locator(`[data-message-id="${updateIds[0]}"]`)).toBeVisible();
  await expect(page.locator('.update-group')).toHaveCount(0);
});

test('opens the fork at a folded run of unread updates, as at its first unread answer', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await chatWithUpdates(request, [
    'Build started.',
    'Tests passed.',
  ]);
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: mainForkId, globalMessage: 'And the logs?' },
  });
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Logs line.\n\n'.repeat(120));
  await detachFakeSession(request);
  const { messages } = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: { messageIds: [messages.at(-1)!.id] },
  });

  await page.goto(`/e/${explorationId}`);

  await expect(page.locator('.update-group')).toBeInViewport();
});
