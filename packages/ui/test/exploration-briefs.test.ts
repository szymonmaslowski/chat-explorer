import type { ForkBrief } from '@shared/brief';
import type { ChangeSet, Fork } from '@shared/types';
import { expect, it, vi } from 'vitest';

vi.mock('../src/api', async (importOriginal) => {
  const { ApiError } = await importOriginal<typeof import('../src/api')>();
  return { ApiError, api: {} };
});

const { applyChangeSet, applyEvent, emptyState, toStoredChat, applyStoredChat } =
  await import('../src/stores/exploration');

const brief = (changes: Partial<ForkBrief> = {}): ForkBrief => ({
  forkId: 'f1',
  text: 'Handles the Brief.',
  updatedAt: 1,
  coversMessageId: 'm2',
  writtenAt: 1,
  writtenMessageId: 'm2',
  ...changes,
});

const noChanges = (changes: Partial<ChangeSet>): ChangeSet => ({
  seq: 2,
  reset: false,
  exploration: null,
  forks: [],
  messages: [],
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
  deleted: [],
  sessionStatus: 'listening',
  runnerOffline: false,
  terminalAttached: false,
  notListeningSince: null,
  ...changes,
});

it("keeps a fork's Brief from the live event, replacing the one before", () => {
  const state = emptyState('e');
  applyEvent(state, { type: 'brief.updated', brief: brief() });
  applyEvent(state, { type: 'brief.updated', brief: brief({ text: 'Newer.', updatedAt: 2 }) });
  expect(state.briefs.get('f1')).toEqual(brief({ text: 'Newer.', updatedAt: 2 }));
});

it('takes Briefs from the change log, and drops one the log says is gone', () => {
  const state = emptyState('e');
  applyChangeSet(state, noChanges({ briefs: [brief(), brief({ forkId: 'f2' })] }));
  expect([...state.briefs.keys()]).toEqual(['f1', 'f2']);
  applyChangeSet(state, noChanges({ deleted: [{ kind: 'fork_brief', id: 'f2' }] }));
  expect([...state.briefs.keys()]).toEqual(['f1']);
});

it("keeps Briefs in the device's copy of the chat, and reads a copy made before them", () => {
  const state = emptyState('e');
  state.exploration = {
    id: 'e',
    title: 'T',
    summary: '',
    model: 'sonnet',
    defaultPage: 'map',
    briefInstructions: '',
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    deletedAt: null,
  } as NonNullable<typeof state.exploration>;
  applyEvent(state, { type: 'brief.updated', brief: brief() });
  const stored = toStoredChat(state)!;
  expect(stored.briefs).toEqual([brief()]);
  const restored = emptyState('e');
  applyStoredChat(restored, stored, { withPending: false });
  expect(restored.briefs.get('f1')).toEqual(brief());
  const older = { ...stored, briefs: undefined };
  const fromOlder = emptyState('e');
  applyStoredChat(fromOlder, older, { withPending: false });
  expect(fromOlder.briefs.size).toBe(0);
});

it("takes a split's Briefs: the new fork's, and none for the fork whose Brief moved to it", () => {
  const state = emptyState('e');
  applyEvent(state, { type: 'brief.updated', brief: brief() });
  const newFork = { id: 'f2', parentForkId: 'f1' } as Fork;

  applyEvent(state, {
    type: 'fork.split',
    fork: newFork,
    forks: [newFork],
    messages: [],
    comments: [],
    bookmarks: [],
    activities: [],
    notes: [],
    forkRuns: [],
    briefs: [brief({ forkId: 'f2' })],
  });

  expect([...state.briefs.values()]).toEqual([brief({ forkId: 'f2' })]);
});
