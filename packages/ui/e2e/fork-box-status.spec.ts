import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { answeredChat, attachFakeSession, detachFakeSession, shimId, test } from './helpers';

function fakeRunner(request: APIRequestContext) {
  const token = readFileSync(
    join(tmpdir(), 'chat-explorer-e2e', 'runner', 'machine-token'),
    'utf8',
  ).trim();
  const call = async (path: string, data: object) =>
    (
      await request.post(`/api/runner/${path}`, {
        data,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
  return { call };
}

const box = (page: Page, forkId: string) => page.locator(`[data-fork-id="${forkId}"]`);
const status = (card: Locator) => card.getByRole('img', { name: /^Status: / });

test('shows each fork box the status of its fork, live, on the map and the board', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Research caching' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const mainForkId = lease.forkId;
  const fork = `forks/${mainForkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });

  await page.goto(`/e/${explorationId}/map`);
  await expect(status(box(page, mainForkId))).toHaveAccessibleName('Status: working');

  await runner.call(`${fork}/answer`, {
    leaseId: lease.leaseId,
    content: 'Use a cache in front of the database.',
    seenUpTo: messages.at(-1).id,
  });
  await runner.call(`${fork}/turn/finish`, {
    leaseId: lease.leaseId,
    upToMessageId: messages.at(-1).id,
  });
  await runner.call(`${fork}/release`, { leaseId: lease.leaseId });
  await expect(status(box(page, mainForkId))).toHaveAccessibleName('Status: done');

  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: mainForkId, globalMessage: 'Side topic', newFork: true },
  });
  // The claim that delivers the submission creates the new fork; the next one takes it.
  let side = null;
  for (let attempt = 0; attempt < 3 && !side?.lease; attempt += 1) {
    side = await runner.call('claim', { runnerId: 'e2e-runner', explorationId, waitMs: 5_000 });
  }
  const sideForkId = side.lease.forkId;
  await runner.call(`forks/${sideForkId}/turn/start`, { leaseId: side.lease.leaseId });
  await expect(status(box(page, sideForkId))).toHaveAccessibleName('Status: working');
  await expect(status(box(page, mainForkId))).toHaveAccessibleName('Status: done');
  await expect(page.locator('.fork-box').filter({ hasText: 'awaiting answer' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Board view' }).click();
  await expect(status(box(page, mainForkId))).toHaveAccessibleName('Status: done');
  await expect(status(box(page, sideForkId))).toHaveAccessibleName('Status: working');
  await expect(page.locator('.board-card').filter({ hasText: 'awaiting answer' })).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

  test("shows the main fork's box as working while the terminal works on it", async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
    const mainForkId = snapshot.forks.find(
      (each: { parentForkId: string | null }) => each.parentForkId === null,
    ).id;
    await attachFakeSession(request, explorationId);
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: mainForkId, globalMessage: 'Go on' },
    });
    await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
      data: { shimId, waitMs: 1_000 },
    });

    await page.goto(`/e/${explorationId}/map`);
    for (const view of ['map', 'board']) {
      if (view === 'board') await page.getByRole('button', { name: 'Board view' }).click();
      const card = box(page, mainForkId);
      const icon = status(card);
      await expect(icon).toHaveAccessibleName('Status: working');
      const cardBounds = (await card.boundingBox())!;
      const iconBounds = (await icon.boundingBox())!;
      expect(iconBounds.x).toBeGreaterThanOrEqual(cardBounds.x);
      expect(iconBounds.x + iconBounds.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);
      expect(iconBounds.y + iconBounds.height).toBeLessThanOrEqual(
        cardBounds.y + cardBounds.height,
      );
      // It leads the message count, away from the unread dot in the corner, and the count fits.
      const count = card.locator('.count');
      const countBounds = (await count.boundingBox())!;
      expect(iconBounds.x + iconBounds.width).toBeLessThanOrEqual(countBounds.x);
      expect(await count.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
    }
    await detachFakeSession(request);
  });
});
