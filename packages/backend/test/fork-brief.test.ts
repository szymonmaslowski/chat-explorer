import { describe, expect, it } from 'vitest';
import { briefMaxLength } from '@chat-explorer/shared/brief.js';
import { StoreError } from '../src/store/errors.js';
import { createTestStore, seedConversation } from './helpers.js';

describe('fork briefs', () => {
  it('has no Brief for a fork until one is written', () => {
    const { store } = createTestStore();
    const { mainForkId } = seedConversation(store);
    expect(store.forkBrief(mainForkId)).toBeNull();
  });

  it('stores the text with the time and the newest message it covers', () => {
    const { store, clock } = createTestStore();
    const { mainForkId, answer } = seedConversation(store);
    clock.now = 2_000_000;
    expect(store.setForkBrief({ forkId: mainForkId, text: '  Builds the Brief.  ' })).toEqual({
      forkId: mainForkId,
      length: 'Builds the Brief.'.length,
    });
    expect(store.forkBrief(mainForkId)).toEqual({
      text: 'Builds the Brief.',
      updatedAt: 2_000_000,
      coversMessageId: answer.id,
    });
  });

  it('replaces the previous Brief and moves its mark to the newest message', () => {
    const { store, clock } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setForkBrief({ forkId: mainForkId, text: 'First' });
    store.submit(explorationId, mainForkId, 'Next question');
    const newest = store.readFork(mainForkId).messages.at(-1)!;
    clock.now = 3_000_000;
    store.setForkBrief({ forkId: mainForkId, text: 'Second' });
    expect(store.forkBrief(mainForkId)).toEqual({
      text: 'Second',
      updatedAt: 3_000_000,
      coversMessageId: newest.id,
    });
  });

  it('refuses a Brief over the limit and says how much to cut', () => {
    const { store } = createTestStore();
    const { mainForkId } = seedConversation(store);
    const write = () =>
      store.setForkBrief({ forkId: mainForkId, text: 'x'.repeat(briefMaxLength + 25) });
    expect(write).toThrow(StoreError);
    expect(write).toThrow(/Cut at least 25 characters/);
    expect(store.forkBrief(mainForkId)).toBeNull();
    store.setForkBrief({ forkId: mainForkId, text: 'x'.repeat(briefMaxLength) });
    expect(store.forkBrief(mainForkId)!.text).toHaveLength(briefMaxLength);
  });

  it('refuses an empty Brief and an unknown fork', () => {
    const { store } = createTestStore();
    const { mainForkId } = seedConversation(store);
    expect(() => store.setForkBrief({ forkId: mainForkId, text: '   ' })).toThrow(StoreError);
    expect(() => store.setForkBrief({ forkId: 'fork_missing', text: 'x' })).toThrow(StoreError);
    expect(() => store.forkBrief('fork_missing')).toThrow(StoreError);
  });

  it('goes with its chat when the chat is purged', () => {
    const { store, database } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setForkBrief({ forkId: mainForkId, text: 'Gone soon' });
    store.purgeExploration(explorationId);
    expect(database.get('SELECT count(*) AS count FROM fork_briefs')).toEqual({ count: 0 });
  });
});
