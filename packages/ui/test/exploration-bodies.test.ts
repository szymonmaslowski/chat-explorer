import type { LightSnapshot, MessageHead } from '@shared/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The device keeps the first part of an answer that has grown on the daemon since.
const firstPart = 'First part.';
const grown = 'First part.\n\nSecond part.';
const deviceBodies = new Map<string, string>();
vi.mock('../src/lib/local-store', () => ({
  readBodies: async (ids: string[]) =>
    new Map(ids.flatMap((id) => (deviceBodies.has(id) ? [[id, deviceBodies.get(id)!]] : []))),
  writeBodies: async () => {},
}));
const fetched: string[][] = [];
let reachable = true;
vi.mock('../src/api', async (importOriginal) => {
  const { ApiError } = await importOriginal<typeof import('../src/api')>();
  return {
    ApiError,
    api: {
      messageBodies: async (_explorationId: string, ids: string[]) => {
        fetched.push(ids);
        if (!reachable) throw new TypeError('Failed to fetch');
        return ids.map((id) => ({ id, content: grown }));
      },
    },
  };
});

const { applySnapshot, emptyState, loadBodies } = await import('../src/stores/exploration');

const answer: MessageHead = {
  id: 'a000000001',
  explorationId: 'chat_e',
  forkId: 'fork_main',
  parentId: null,
  role: 'assistant',
  sender: null,
  source: 'live',
  kind: 'reply',
  createdAt: 0,
  readAt: null,
  answers: [],
  contentLength: grown.length,
};
const lightSnapshot = (messages: MessageHead[]) =>
  ({
    exploration: { id: 'chat_e' },
    forks: [],
    messages,
    comments: [],
    queuedSubmissions: [],
    files: [],
    replyDrafts: [],
    noteGroups: [],
    notes: [],
    bookmarks: [],
    forkRuns: [],
    briefs: [],
    activities: [],
    requests: [],
    activitySummaries: [],
    seq: 1,
    sessionStatus: 'detached',
    runnerOffline: false,
    terminalAttached: false,
    notListeningSince: null,
  }) as unknown as LightSnapshot;

beforeEach(() => {
  deviceBodies.clear();
  fetched.length = 0;
  reachable = true;
});

describe("an answer's text kept from before it grew", () => {
  it('is loaded again once a light load says the answer is longer', async () => {
    const state = emptyState('chat_e');
    state.bodies.set(answer.id, firstPart);

    applySnapshot(state, lightSnapshot([answer]), { withPending: false });
    await loadBodies(state, [answer.id]);

    expect(state.bodies.get(answer.id)).toBe(grown);
  });

  it("is fetched again instead of the device's copy", async () => {
    const state = emptyState('chat_e');
    deviceBodies.set(answer.id, firstPart);
    applySnapshot(state, lightSnapshot([answer]), { withPending: false });

    await loadBodies(state, [answer.id]);

    expect([state.bodies.get(answer.id), fetched]).toEqual([grown, [[answer.id]]]);
  });

  it('still shows while the daemon is out of reach', async () => {
    const state = emptyState('chat_e');
    deviceBodies.set(answer.id, firstPart);
    applySnapshot(state, lightSnapshot([answer]), { withPending: false });
    reachable = false;

    await loadBodies(state, [answer.id]).catch(() => {});

    expect(state.bodies.get(answer.id)).toBe(firstPart);
  });
});
