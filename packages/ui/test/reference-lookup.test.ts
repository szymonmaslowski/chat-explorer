import type { Reference } from '@shared/references';
import type { Exploration, ExplorationListItem, Fork, Note } from '@shared/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { knownChats, rememberChats } from '../src/lib/known-chats';
import { forkFacts, noteTitles, openChatFacts, referenceLookup } from '../src/lib/reference-lookup';
import { openExploration } from '../src/stores/exploration';

// The open chat's store is taken as it is, with no daemon behind it.
vi.mock('../src/lib/event-stream', () => ({ openEventStream: () => ({ close: () => {} }) }));

const fork = (changes: Partial<Fork> = {}) =>
  ({
    id: 'fork_aaaaaaaaaa',
    summary: 'Plan',
    parentForkId: null,
    archivedAt: null,
    tipMessageId: 'one',
    ...changes,
  }) as Fork;

describe('the facts a fork chip shows', () => {
  it('stay the same object while a fork changes in ways a chip does not show', () => {
    const state = reactive({ forks: new Map([['fork_aaaaaaaaaa', fork()]]) });
    const before = forkFacts(state).value;
    state.forks.set('fork_aaaaaaaaaa', fork({ tipMessageId: 'two' }));
    expect(forkFacts(state).value).toBe(before);
  });

  it('change with the title and with archiving', () => {
    const state = reactive({ forks: new Map([['fork_aaaaaaaaaa', fork()]]) });
    const before = forkFacts(state).value;
    state.forks.set('fork_aaaaaaaaaa', fork({ summary: 'Plan, revised' }));
    const renamed = forkFacts(state).value;
    expect(renamed).not.toBe(before);
    expect(renamed.get('fork_aaaaaaaaaa')?.title).toBe('Plan, revised');
    state.forks.set('fork_aaaaaaaaaa', fork({ summary: 'Plan, revised', archivedAt: 1 }));
    expect(forkFacts(state).value.get('fork_aaaaaaaaaa')?.archived).toBe(true);
  });
});

const listed = (id: string, changes: Partial<ExplorationListItem> = {}) =>
  ({ id, title: 'Other chat', archivedAt: null, ...changes }) as ExplorationListItem;

const chatReference = (id: string): Reference => ({ kind: 'chat', id, chatId: id, hash: '' });

describe('chat chips of chats the list has shown', () => {
  const lookup = referenceLookup('chat_aaaaaaaaaa');
  beforeEach(() => knownChats.clear());

  it.each([
    ['its title', listed('chat_bbbbbbbbbb'), { title: 'Other chat', muted: false }],
    ['no title', listed('chat_bbbbbbbbbb', { title: '' }), { title: '', muted: false }],
    [
      'its title, quieter, when archived',
      listed('chat_bbbbbbbbbb', { archivedAt: 1 }),
      { title: 'Other chat', muted: true },
    ],
  ])('show %s and link to the chat by path', (_case, item, shown) => {
    rememberChats([item]);

    expect(lookup(chatReference('chat_bbbbbbbbbb'))).toEqual({
      ...shown,
      href: '/e/chat_bbbbbbbbbb',
    });
  });

  it('leave a chat the list has not shown as text', () => {
    rememberChats([listed('chat_bbbbbbbbbb')]);

    expect([
      lookup(chatReference('chat_bbbbbbbbbb'))?.title,
      lookup(chatReference('chat_zzzzzzzzzz')),
    ]).toEqual(['Other chat', null]);
  });
});

describe('the chat chip of the open chat', () => {
  const exploration = (changes: Partial<Exploration> = {}) =>
    ({
      id: 'chat_aaaaaaaaaa',
      title: 'Open chat',
      summary: '',
      archivedAt: null,
      ...changes,
    }) as Exploration;

  it('shows the open chat’s own title, quieter when archived, over what the list showed', () => {
    const state = openExploration('chat_aaaaaaaaaa');
    rememberChats([listed('chat_aaaaaaaaaa', { title: 'Stale title' })]);

    state.exploration = exploration({ archivedAt: 1 });

    expect(referenceLookup('chat_aaaaaaaaaa')(chatReference('chat_aaaaaaaaaa'))).toEqual({
      title: 'Open chat',
      href: '/e/chat_aaaaaaaaaa',
      muted: true,
    });
  });

  it('stays the same object while the chat changes in ways a chip does not show', () => {
    const state = reactive({ exploration: exploration() });
    const before = openChatFacts(state).value;

    state.exploration = exploration({ summary: 'New summary' });

    expect(openChatFacts(state).value).toBe(before);
  });
});

const note = (changes: Partial<Note> = {}) =>
  ({
    id: 'note_aaaaaaaaaa',
    topic: 'Cache rules',
    description: 'Keep it warm',
    checked: false,
    ...changes,
  }) as Note;

describe('the titles note chips show', () => {
  it('stays the same map while a note changes in ways a chip does not show', () => {
    const state = reactive({ notes: new Map([['note_aaaaaaaaaa', note()]]) });
    const before = noteTitles(state).value;

    state.notes.set('note_aaaaaaaaaa', note({ checked: true }));

    expect(noteTitles(state).value).toBe(before);
  });

  it('changes with the title', () => {
    const state = reactive({ notes: new Map([['note_aaaaaaaaaa', note()]]) });
    const before = noteTitles(state).value;

    state.notes.set('note_aaaaaaaaaa', note({ topic: 'Cache rules, revised' }));

    expect(noteTitles(state).value).not.toBe(before);
    expect(noteTitles(state).value).toEqual(new Map([['note_aaaaaaaaaa', 'Cache rules, revised']]));
  });
});
