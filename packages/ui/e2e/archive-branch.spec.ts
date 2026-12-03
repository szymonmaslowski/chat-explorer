import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

// main → middle → bottom. Archiving one fork leaves the others as they were, and the graph keeps
// a fork of the other state when it holds up a shown one.
test('archiving one fork keeps the forks above and below it, and the graph keeps the branch', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Started.');
  const forks = async () =>
    ((await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot).forks;
  const branch = async (fromId: string, text: string) => {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: fromId, globalMessage: text, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, `Answer to ${text}`);
    return (await forks()).find((fork) => fork.summary === text) ?? (await forks()).at(-1)!;
  };
  const [main] = await forks();
  const middle = await branch(main!.id, 'Middle');
  const bottom = await branch(middle.id, 'Bottom');
  await detachFakeSession(request);

  await request.post(`/api/forks/${middle.id}/archive`);
  const after = await forks();
  expect(after.find((fork) => fork.id === bottom.id)!.archivedAt).toBeNull();

  // The fork below stays open for replies.
  await page.goto(`/e/${explorationId}/f/${bottom.id}`);
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.locator('.archived-label')).toHaveCount(0);

  // The live graph keeps the archived middle fork, so the bottom one still hangs from Main.
  await page.evaluate(
    (id) => localStorage.setItem(`chat-explorer.map-view.${id}`, 'graph'),
    explorationId,
  );
  await page.goto(`/e/${explorationId}/f/${bottom.id}`);
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  const box = (id: string) => page.locator(`.fork-box[data-fork-id="${id}"]`);
  await expect(box(bottom.id)).toBeVisible();
  await expect(box(middle.id)).toBeVisible();
  await expect(box(middle.id)).toHaveClass(/archived/);
  await expect(box(bottom.id)).not.toHaveClass(/archived/);

  // The archived graph shows the archived fork with the live Main above it.
  await page.getByRole('button', { name: 'Show only archived forks (1)' }).click();
  await expect(box(middle.id)).toBeVisible();
  await expect(box(main!.id)).toBeVisible();
  await expect(box(bottom.id)).toHaveCount(0);

  // Restoring the middle fork leaves the bottom one as it was.
  await request.post(`/api/forks/${middle.id}/unarchive`);
  expect((await forks()).every((fork) => fork.archivedAt === null)).toBe(true);
});
