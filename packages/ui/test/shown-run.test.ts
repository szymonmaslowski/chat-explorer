import type { Fork, ForkRun, MessageHead } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { shownRun } from '../src/lib/read-state';

const fork = (parentForkId: string | null) =>
  ({ id: 'fork_side', parentForkId, tipMessageId: 'msg_user', baseMessageId: null }) as Fork;
const messages = new Map([['msg_user', { id: 'msg_user', role: 'user' } as MessageHead]]);
const run = (changes: Partial<ForkRun>) => ({ status: 'working', ...changes }) as ForkRun;

describe('the run a fork status shows', () => {
  it('follows the terminal session for the main fork until a runner has run it', () => {
    expect(shownRun(fork(null), messages, undefined)).toBeUndefined();
  });

  it('follows the terminal session for a fork the terminal holds', () => {
    expect(shownRun(fork('fork_main'), messages, run({ heldByTerminal: true }))).toBeUndefined();
  });

  it("shows a runner's run as it is", () => {
    expect(shownRun(fork(null), messages, run({ heldByTerminal: false }))).toEqual({
      status: 'working',
      awaitingAnswer: true,
      factoryDetail: null,
    });
  });

  it.each(['building', 'working'] as const)(
    'shows where the factory run of a fork %s is',
    (status) => {
      const shown = run({ status, statusDetail: 'Reviewer, round 2', heldByTerminal: false });

      expect(shownRun(fork('fork_main'), messages, shown)).toMatchObject({
        status,
        factoryDetail: 'Reviewer, round 2',
      });
    },
  );

  it('shows a fork nobody has run yet as waiting for its unanswered message', () => {
    expect(shownRun(fork('fork_main'), messages, undefined)).toEqual({
      status: 'idle',
      awaitingAnswer: true,
      factoryDetail: null,
    });
  });

  it('shows a fork as waiting for its unanswered message after an update came', () => {
    const withUpdate = new Map([
      ...messages,
      [
        'msg_update',
        {
          id: 'msg_update',
          forkId: 'fork_side',
          parentId: 'msg_user',
          role: 'assistant',
          kind: 'update',
        } as MessageHead,
      ],
    ]);
    const endsWithUpdate = { ...fork('fork_main'), tipMessageId: 'msg_update' };

    expect(shownRun(endsWithUpdate, withUpdate, undefined)).toEqual({
      status: 'idle',
      awaitingAnswer: true,
      factoryDetail: null,
    });
  });
});
