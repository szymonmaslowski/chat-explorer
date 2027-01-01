import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

function setup() {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  context.store.attach({
    explorationId: conversation.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  return { ...context, ...conversation };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('feedback hub', () => {
  it('returns pending forks immediately', async () => {
    const { store, hub, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'hello');
    const result = await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 });
    expect(result).toMatchObject({ status: 'feedback', forks: [{ forkId: mainForkId }] });
    hub.stop();
  });

  it('wakes a waiting call when a submission is queued, after the queued event', async () => {
    const { store, hub, events, explorationId, mainForkId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });
    expect(hub.status(explorationId)).toBe('listening');
    store.submit(explorationId, mainForkId, 'hello');
    const result = await waiting;
    expect(result.status).toBe('feedback');
    const types = events.map((event) => event.type);
    expect(types.indexOf('submission.queued')).toBeLessThan(types.indexOf('submission.delivered'));
    hub.stop();
  });

  it('times out when nothing arrives', async () => {
    vi.useFakeTimers();
    const { hub, explorationId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await waiting).toEqual({ status: 'timeout' });
    hub.stop();
  });

  it('tells the old session it was detached when another one takes over', async () => {
    const { store, hub, explorationId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });
    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: true });
    expect(await waiting).toEqual({ status: 'detached' });
    expect(await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 })).toEqual({
      status: 'detached',
    });
    hub.stop();
  });

  it('keeps the session of an archived exploration listening', async () => {
    const { store, hub, explorationId, mainForkId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });
    store.archiveExploration(explorationId);
    store.submit(explorationId, mainForkId, 'Still here?');
    expect(await waiting).toMatchObject({ status: 'feedback' });
    hub.stop();
  });

  it('tells the session the exploration was deleted', async () => {
    const { store, hub, explorationId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });
    store.deleteExploration(explorationId);
    expect(await waiting).toEqual({ status: 'deleted' });
    hub.stop();
  });

  it('keeps reporting listening between two long-poll rounds', async () => {
    vi.useFakeTimers();
    const { hub, explorationId } = setup();
    const round = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await round;
    expect(hub.status(explorationId)).toBe('listening');
    hub.stop();
  });

  it('stops reporting listening once feedback was handed over', async () => {
    const { store, hub, explorationId, mainForkId } = setup();
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });
    store.submit(explorationId, mainForkId, 'hello');
    await waiting;
    expect(hub.status(explorationId)).toBe('working');
    hub.stop();
  });

  it('reports working while delivered forks wait for an answer', async () => {
    const { store, hub, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'hello');
    store.deliverQueued(explorationId);
    expect(hub.status(explorationId)).toBe('working');
    hub.stop();
  });

  it('reports detached when no session is attached', () => {
    const { store, hub, explorationId } = setup();
    store.detach('shim-a');
    expect(hub.status(explorationId)).toBe('detached');
    hub.stop();
  });
});

describe('since when the terminal session has not listened', () => {
  it('is none while a wait is open or the next round is due, then when the last wait ended', async () => {
    const { hub, clock, events, explorationId } = setup();
    clock.now += 30_000;
    const waiting = hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    const whileOpen = hub.notListeningSince(explorationId);
    await waiting;
    const endedAt = clock.now;
    const betweenRounds = hub.notListeningSince(explorationId);

    clock.now += 6_000;
    hub.refreshStatus(explorationId);

    expect([whileOpen, betweenRounds, hub.notListeningSince(explorationId)]).toEqual([
      null,
      null,
      endedAt,
    ]);
    expect(events.filter((event) => event.type === 'session.status').at(-1)).toMatchObject({
      notListeningSince: endedAt,
    });
    hub.stop();
  });

  it('is none again, in the status the page gets, once a wait opens', async () => {
    const { hub, clock, events, explorationId } = setup();
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    clock.now += 6_000;
    hub.refreshStatus(explorationId);

    void hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });

    expect(events.filter((event) => event.type === 'session.status').at(-1)).toMatchObject({
      status: 'listening',
      notListeningSince: null,
    });
    hub.stop();
  });

  it('counts at once from when the session attached, before its first wait, in the chat the page loads', async () => {
    const { request, store, clock } = createTestApp();
    const { explorationId } = seedConversation(store);
    const attachedAt = clock.now;
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    clock.now += 1_000;

    const snapshot = await (await request(`/api/explorations/${explorationId}`)).json();

    expect(snapshot).toMatchObject({ sessionStatus: 'paused', notListeningSince: attachedAt });
  });

  it('counts again from when a session took over, in the status the page gets', () => {
    const { store, hub, clock, events, explorationId } = setup();
    clock.now += 600_000;
    store.heartbeat('shim-a');
    hub.refreshStatus(explorationId);

    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: true });

    expect(events.filter((event) => event.type === 'session.status').at(-1)).toMatchObject({
      status: 'paused',
      notListeningSince: clock.now,
    });
    hub.stop();
  });

  it('is none with no live session attached', async () => {
    const { request, store } = createTestApp();
    const { explorationId } = seedConversation(store);

    const changes = await (
      await request(`/api/explorations/${explorationId}/changes?after=0`)
    ).json();

    expect(changes).toMatchObject({ sessionStatus: 'detached', notListeningSince: null });
  });
});
