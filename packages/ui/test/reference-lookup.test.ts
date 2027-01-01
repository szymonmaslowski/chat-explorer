import type { Fork, Note } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { noteTitle } from '../src/lib/notes';
import { forkFacts, noteTitles } from '../src/lib/reference-lookup';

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

const note = (changes: Partial<Note> = {}) =>
  ({
    id: 'note_aaaaaaaaaa',
    topic: 'Cache rules',
    description: 'Keep it warm',
    checked: false,
    ...changes,
  }) as Note;

describe('the title a note chip shows', () => {
  it.each([
    ['the topic', { topic: 'Cache rules' }, 'Cache rules'],
    [
      'the first six words of the description when there is no topic',
      { topic: null, description: '  One two\nthree four  five six seven eight' },
      'One two three four five six',
    ],
    ['nothing for a note with neither', { topic: null, description: '' }, ''],
  ])('is %s', (_case, changes, title) => {
    expect(noteTitle(note(changes))).toBe(title);
  });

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
