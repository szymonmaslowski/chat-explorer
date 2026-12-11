import type { Fork } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { forkFacts } from '../src/lib/reference-lookup';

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
