import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import {
  attachFakeSession,
  awaitFeedback,
  deliverAndAnswer,
  detachFakeSession,
  test,
} from './helpers';
import { factoryFork } from './factory-helpers';

test.use({ graphByDefault: false });

// Plays a runner against the daemon's runner API, with the machine token the daemon made.
function fakeRunner(request: APIRequestContext) {
  const token = readFileSync(
    join(tmpdir(), 'chat-explorer-e2e', 'runner', 'machine-token'),
    'utf8',
  ).trim();
  return async (path: string, data: object) =>
    (
      await request.post(`/api/runner/${path}`, {
        data,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
}

// A chat with Redis in "system", Memcached in "UX" and CDN with no column, none of them working.
async function filedChat(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const forks = async () =>
    ((await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot).forks;
  const [main] = await forks();
  for (const message of ['What about Redis?', 'And Memcached?', 'Or a CDN?']) {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: main!.id, globalMessage: message, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Answered.');
  }
  await detachFakeSession(request);
  const all = await forks();
  const byName = (summary: string) => all.find((fork) => fork.summary === summary)!;
  const columnIds: string[] = [];
  for (const name of ['system', 'UX']) {
    const exploration = await (
      await request.post(`/api/explorations/${explorationId}/board-columns`, { data: { name } })
    ).json();
    columnIds.push(exploration.boardColumns.at(-1).id);
  }
  const redis = byName('What about Redis?');
  const memcached = byName('And Memcached?');
  await request.post(`/api/forks/${redis.id}/move`, {
    data: { columnId: columnIds[0], afterForkId: null },
  });
  await request.post(`/api/forks/${memcached.id}/move`, {
    data: { columnId: columnIds[1], afterForkId: null },
  });
  return { explorationId, redis, memcached };
}

// Sends the fork a message and has the runner start a turn on it; the returned call ends the turn.
async function startTurn(request: APIRequestContext, explorationId: string, forkId: string) {
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId, globalMessage: 'One more question.' },
  });
  const runner = fakeRunner(request);
  const { lease } = await runner('claim', { runnerId: 'e2e-runner', explorationId, waitMs: 5_000 });
  expect(lease.forkId).toBe(forkId);
  const { messages } = await runner(`forks/${forkId}/input`, { leaseId: lease.leaseId });
  await runner(`forks/${forkId}/turn/start`, { leaseId: lease.leaseId });
  return async () => {
    await runner(`forks/${forkId}/answer`, {
      leaseId: lease.leaseId,
      content: 'Done.',
      seenUpTo: messages.at(-1).id,
    });
    await runner(`forks/${forkId}/turn/finish`, {
      leaseId: lease.leaseId,
      upToMessageId: messages.at(-1).id,
    });
    await runner(`forks/${forkId}/release`, { leaseId: lease.leaseId });
  };
}

const cards = (page: Page) => page.locator('div.board .board-card');
const filter = (page: Page) => page.getByRole('button', { name: /^Working \(\d+\)$/ });

test('the working filter hides idle forks, keeps the columns, and follows forks live', async ({
  page,
  request,
}) => {
  const { explorationId, redis, memcached } = await filedChat(request);
  await page.goto(`/e/${explorationId}/map`);
  await expect(cards(page)).toHaveCount(4);
  await expect(filter(page)).toHaveText('Working (0)');
  await expect(filter(page)).toHaveAttribute('aria-pressed', 'false');

  await filter(page).click();
  await expect(filter(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(cards(page)).toHaveCount(0);
  // The board keeps its shape: both columns in their order, and Ungrouped, each saying it's idle.
  await expect(page.locator('.column-heading h2')).toHaveText(['system', 'UX']);
  await expect(page.locator('.column-body')).toHaveText(['Nothing working.', 'Nothing working.']);
  await expect(page.locator('.ungrouped')).toContainText('Nothing working.');
  await expect(page.locator('.main-row')).toContainText('nothing working');

  const finishRedis = await startTurn(request, explorationId, redis.id);
  await expect(filter(page)).toHaveText('Working (1)');
  await expect(cards(page)).toHaveText([/What about Redis\?/]);
  await expect(page.locator('[data-column="system"] .board-card')).toHaveCount(1);
  await expect(page.locator('[data-column="UX"] .column-body')).toHaveText('Nothing working.');

  await finishRedis();
  await expect(filter(page)).toHaveText('Working (0)');
  await expect(cards(page)).toHaveCount(0);

  await startTurn(request, explorationId, memcached.id);
  await expect(page.locator('[data-column="UX"] .board-card')).toContainText('And Memcached?');
  await expect(cards(page)).toHaveCount(1);

  // The choice stays on this device for this chat.
  await page.reload();
  await expect(filter(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(cards(page)).toHaveCount(1);

  await filter(page).click();
  await expect(cards(page)).toHaveCount(4);
  await page.reload();
  await expect(filter(page)).toHaveAttribute('aria-pressed', 'false');
});

test('the working filter counts the main fork while an attached terminal session works on it', async ({
  page,
  request,
}) => {
  const { explorationId } = await filedChat(request);
  await page.goto(`/e/${explorationId}/map`);
  await filter(page).click();
  await expect(filter(page)).toHaveText('Working (0)');
  const main = (await (await request.get(`/api/explorations/${explorationId}`)).json()).forks.find(
    (fork: { parentForkId: string | null }) => fork.parentForkId === null,
  );
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: main.id, globalMessage: 'One more question.' },
  });

  await attachFakeSession(request, explorationId);
  await awaitFeedback(request, explorationId);
  await expect(filter(page)).toHaveText('Working (1)');
  await expect(page.locator('.main-row .board-card')).toHaveCount(1);
  await expect(cards(page)).toHaveCount(1);

  await detachFakeSession(request);
  await expect(filter(page)).toHaveText('Working (0)');
  await expect(cards(page)).toHaveCount(0);
});

test('the working filter counts a fork while its factory run goes on after its turn', async ({
  page,
  request,
}) => {
  const { explorationId, startRun } = await factoryFork(request);
  await page.goto(`/e/${explorationId}/map`);
  await filter(page).click();
  await expect(filter(page)).toHaveText('Working (0)');

  const run = await startRun('Add a save button');
  await expect(filter(page)).toHaveText('Working (1)');
  await expect(page.locator('.main-row .board-card')).toHaveCount(1);
  await page.reload();
  await expect(filter(page)).toHaveText('Working (1)');

  await run.report({ type: 'stop', reason: 'cancelled' });
  await expect(filter(page)).toHaveText('Working (0)');
  await expect(cards(page)).toHaveCount(0);
});

test('the working filter fits a phone', async ({ page, request }) => {
  const { explorationId } = await filedChat(request);
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(`/e/${explorationId}/map`);
    await filter(page).click();
    await expect(filter(page)).toHaveAttribute('aria-pressed', 'true');
    const box = (await filter(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await filter(page).click();
  }
});
