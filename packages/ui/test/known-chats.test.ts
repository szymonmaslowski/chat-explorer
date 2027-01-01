import type { ExplorationListItem } from '@shared/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { knownChats, rememberChats, rememberStoredChats } from '../src/lib/known-chats';

const listed = (id: string, changes: Partial<ExplorationListItem> = {}) =>
  ({ id, title: 'Other chat', archivedAt: null, ...changes }) as ExplorationListItem;

describe('the chats the list has shown', () => {
  beforeEach(() => knownChats.clear());

  it('keep the daemon’s title when the stored list arrives after it', () => {
    rememberChats([listed('chat_bbbbbbbbbb', { title: 'Renamed' })]);

    rememberStoredChats([
      listed('chat_bbbbbbbbbb', { title: 'Old name' }),
      listed('chat_cccccccccc', { title: 'Only stored' }),
    ]);

    expect(Object.fromEntries(knownChats)).toEqual({
      chat_bbbbbbbbbb: { title: 'Renamed', archived: false },
      chat_cccccccccc: { title: 'Only stored', archived: false },
    });
  });
});
