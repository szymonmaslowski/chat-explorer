import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  shimId,
  test,
} from './helpers';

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

  test("shows the main fork's box as working while the terminal works on it, its counts beside it", async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
    const mainForkId = snapshot.forks.find(
      (each: { parentForkId: string | null }) => each.parentForkId === null,
    ).id;
    const answer = snapshot.messages.find(
      (message: { role: string }) => message.role === 'assistant',
    );
    await request.post(`/api/explorations/${explorationId}/bookmarks`, {
      data: {
        forkId: mainForkId,
        messageId: answer.id,
        quote: answer.content.slice(0, 7),
        startOffset: 0,
        endOffset: 7,
      },
    });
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
      const messages = card.getByRole('img', { name: '3 messages' });
      const bookmarks = card.getByRole('img', { name: '1 bookmark' });
      await expect(messages).toHaveText('3');
      await expect(bookmarks).toHaveText('1');
      const cardBounds = (await card.boundingBox())!;
      // Status, messages and bookmarks from the left, and the unread dot alone on the right.
      const row = [icon, messages, bookmarks, card.locator('.card-link > .dot')];
      const bounds = await Promise.all(row.map(async (each) => (await each.boundingBox())!));
      expect(bounds[0]!.x).toBeGreaterThanOrEqual(cardBounds.x);
      for (let index = 1; index < bounds.length; index++) {
        expect(bounds[index - 1]!.x + bounds[index - 1]!.width).toBeLessThanOrEqual(
          bounds[index]!.x,
        );
      }
      const last = bounds.at(-1)!;
      expect(last.x + last.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);
      expect(last.x).toBeGreaterThan(cardBounds.x + cardBounds.width / 2);
      expect(bounds[2]!.x + bounds[2]!.width).toBeLessThan(cardBounds.x + cardBounds.width / 2);
    }
    await detachFakeSession(request);
  });
});

test.describe('an archived fork on a phone', () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

  test('marks the box with the archive icon, in full beside its counts', async ({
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
    const main = (await snapshot()).forks[0]!;
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: main.id, globalMessage: 'What about Redis?', newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Redis works too.');
    await detachFakeSession(request);
    const after = await snapshot();
    const child = after.forks.find((fork) => fork.parentForkId !== null)!;
    const answer = after.messages.find(
      (message) => message.forkId === child.id && message.role === 'assistant',
    )!;
    for (const [startOffset, endOffset] of [
      [0, 5],
      [6, 11],
    ]) {
      await request.post(`/api/explorations/${explorationId}/bookmarks`, {
        data: {
          forkId: child.id,
          messageId: answer.id,
          quote: answer.content.slice(startOffset, endOffset),
          startOffset,
          endOffset,
        },
      });
    }
    await request.post(`/api/forks/${child.id}/archive`);

    await page.goto(`/e/${explorationId}/map`);
    await page.getByRole('button', { name: 'Show only archived forks (1)' }).click();
    const card = box(page, child.id);
    const mark = card.getByRole('img', { name: 'Archived' });
    await expect(mark).toBeVisible();
    const row = [
      status(card),
      card.getByRole('img', { name: '2 messages' }),
      card.getByRole('img', { name: '2 bookmarks' }),
      mark,
    ];
    const bounds = await Promise.all(row.map(async (each) => (await each.boundingBox())!));
    for (let index = 1; index < bounds.length; index++) {
      expect(bounds[index - 1]!.x + bounds[index - 1]!.width).toBeLessThanOrEqual(bounds[index]!.x);
    }
    const cardBounds = (await card.boundingBox())!;
    expect(bounds.at(-1)!.x + bounds.at(-1)!.width).toBeLessThanOrEqual(
      cardBounds.x + cardBounds.width,
    );
  });
});
