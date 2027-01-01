import type { Activity, Comment } from '@shared/types';
import { expect, it, vi } from 'vitest';
import type { ExplorationState } from '../src/stores/exploration';

vi.mock('../src/api', async (importOriginal) => {
  const { ApiError } = await importOriginal<typeof import('../src/api')>();
  const unreachable = () => Promise.reject(new TypeError('Failed to fetch'));
  return {
    ApiError,
    api: { createComment: unreachable, updateComment: unreachable, snapshot: unreachable },
  };
});

const { applyServerEvent, emptyState } = await import('../src/stores/exploration');
const { outbox } = await import('../src/stores/outbox');

const comment = (changes: Partial<Comment> = {}): Comment => ({
  id: 'c000000002',
  explorationId: 'e',
  messageId: 'm',
  viewForkId: 'f',
  quote: 'q',
  startOffset: 0,
  endOffset: 1,
  body: 'Body',
  editBody: null,
  type: 'inline',
  status: 'draft',
  submissionId: null,
  replyMessageId: null,
  createdForkId: null,
  noteGroupId: null,
  createdNoteId: null,
  forkGroupId: null,
  draftedByForkId: null,
  boardColumnChoice: null,
  selected: true,
  createdAt: 0,
  updatedAt: 0,
  ...changes,
});

it('keeps the shown comment when a notice changes only when it was updated', () => {
  const shown = comment();
  const state = { explorationId: 'e', comments: new Map([[shown.id, shown]]) } as ExplorationState;
  applyServerEvent(state, { type: 'comment.updated', comment: comment({ updatedAt: 5 }) });
  expect(state.comments.get(shown.id)).toBe(shown);
  applyServerEvent(state, { type: 'comment.updated', comment: comment({ body: 'New' }) });
  expect(state.comments.get(shown.id)).toMatchObject({ body: 'New' });
});

it('keeps a Save made here when the older "created" notice arrives after it', () => {
  const explorationId = 'e';
  const anchor = { messageId: 'm', viewForkId: 'f', quote: 'q', startOffset: 0, endOffset: 1 };
  const state = { explorationId, comments: new Map<string, Comment>() } as ExplorationState;
  outbox.add({
    type: 'comment.create',
    explorationId,
    comment: { id: 'c000000001', ...anchor, body: '', editBody: 'Half' },
  });
  outbox.add({
    type: 'comment.update',
    explorationId,
    commentId: 'c000000001',
    changes: { body: 'Whole', editBody: null },
  });

  const created: Comment = {
    id: 'c000000001',
    explorationId,
    ...anchor,
    body: '',
    editBody: 'Half',
    type: 'inline',
    status: 'draft',
    submissionId: null,
    replyMessageId: null,
    createdForkId: null,
    noteGroupId: null,
    createdNoteId: null,
    forkGroupId: null,
    draftedByForkId: null,
    boardColumnChoice: null,
    selected: true,
    createdAt: 0,
    updatedAt: 0,
  };
  applyServerEvent(state, { type: 'comment.created', comment: created });
  expect(state.comments.get('c000000001')).toMatchObject({ body: 'Whole', editBody: null });
});

it('learns from the session status whether the runner is offline, a terminal attached and since when it has not listened', () => {
  const state = { explorationId: 'e', runnerOffline: false } as ExplorationState;
  applyServerEvent(state, {
    type: 'session.status',
    status: 'paused',
    runnerOffline: true,
    terminalAttached: true,
    notListeningSince: 5_000,
  });
  expect(state).toMatchObject({
    sessionStatus: 'paused',
    runnerOffline: true,
    terminalAttached: true,
    notListeningSince: 5_000,
  });
});

it('notes when this device got a step the daemon sent as it happened', () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const activity: Activity = {
    id: 'activity_1',
    explorationId: 'e',
    forkId: 'f',
    afterMessageId: 'm',
    attempt: 1,
    kind: 'tool',
    text: 'Running gh pr view 110',
    result: null,
    interrupted: false,
    // The daemon's clock runs 20 s ahead of this device's.
    createdAt: 1_020_000,
  };
  const state = emptyState('e');
  applyServerEvent(state, { type: 'activity.added', activity });
  vi.setSystemTime(1_005_000);
  applyServerEvent(state, { type: 'activity.added', activity });
  expect(state.stepsArrivedAt.get(activity.id)).toBe(1_000_000);
  vi.useRealTimers();
});

it("takes a tool call's result for a step the page has, and not for one it hasn't loaded", () => {
  const step = (id: string): Activity => ({
    id,
    explorationId: 'e',
    forkId: 'f',
    afterMessageId: 'm',
    attempt: 1,
    kind: 'tool',
    text: 'Running pnpm test',
    result: null,
    interrupted: false,
    createdAt: 1_000_000,
  });
  const state = emptyState('e');
  applyServerEvent(state, { type: 'activity.added', activity: step('activity_1') });

  for (const id of ['activity_1', 'activity_2']) {
    applyServerEvent(state, {
      type: 'activity.updated',
      activity: { ...step(id), result: 'Tests 12 passed' },
    });
  }

  expect([...state.activities.values()]).toEqual([
    { ...step('activity_1'), result: 'Tests 12 passed' },
  ]);
});

it('swaps in the whole text of an answer a part grew, and what it answers', () => {
  const state = emptyState('e');
  const answer = {
    id: 'a000000001',
    explorationId: 'e',
    forkId: 'f',
    parentId: null,
    role: 'assistant' as const,
    content: 'First part.',
    source: 'live' as const,
    kind: 'reply' as const,
    sender: null,
    createdAt: 1,
    readAt: null,
  };
  applyServerEvent(state, { type: 'message.updated', message: answer });

  applyServerEvent(state, {
    type: 'message.updated',
    message: { ...answer, content: 'First part.\n\n[c:c000000002]\n\nSecond part.' },
  });

  expect(state.bodies.get('a000000001')).toBe('First part.\n\n[c:c000000002]\n\nSecond part.');
  expect(state.messages.get('a000000001')).toMatchObject({ answers: ['c000000002'] });
});
