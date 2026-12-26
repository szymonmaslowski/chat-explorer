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
    });
  });

  it('shows a fork nobody has run yet as waiting for its unanswered message', () => {
    expect(shownRun(fork('fork_main'), messages, undefined)).toEqual({
      status: 'idle',
      awaitingAnswer: true,
    });
  });
});
