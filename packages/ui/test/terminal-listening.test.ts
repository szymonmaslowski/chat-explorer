import { describe, expect, it } from 'vitest';
import {
  notListeningAfterMs,
  oldestQueuedAt,
  terminalNotListening,
} from '../src/lib/terminal-listening';

const now = 10_000_000;
// A message waiting 2 min for a terminal session that stopped listening 3 min ago.
const waiting = {
  answeredByTerminal: true,
  sessionStatus: 'paused' as const,
  notListeningSince: now - 3 * 60_000,
  waitingSince: now - 2 * 60_000,
  now,
};

describe('the terminal-not-listening line', () => {
  it('says how long the message has waited once the session stopped listening over a minute ago', () => {
    expect(terminalNotListening(waiting)).toBe(
      'Terminal not listening: your message has waited 2 min',
    );
  });

  it.each([
    ['the session stopped listening under a minute ago', { notListeningSince: now - 30_000 }],
    [
      'the session stopped listening exactly at the limit',
      { notListeningSince: now - notListeningAfterMs },
    ],
    ['the session has a wait for feedback open', { notListeningSince: null }],
    ['a runner answers the fork', { answeredByTerminal: false }],
    ['no message waits, as once it is answered', { waitingSince: null }],
    ['no session is attached', { sessionStatus: 'detached' as const }],
    [
      'the session is busy with a turn it took up under a minute ago',
      { sessionStatus: 'working' as const, notListeningSince: now - 40_000 },
    ],
  ])('shows nothing when %s', (_case, changes) => {
    expect(terminalNotListening({ ...waiting, ...changes })).toBeNull();
  });
});

describe('whether a message waits for a terminal that stopped listening', () => {
  // The session has had no wait for feedback open for 2 min, busy or gone.
  const line = (queued: { createdAt: number }[]) =>
    terminalNotListening({
      answeredByTerminal: true,
      sessionStatus: 'working',
      notListeningSince: now - 2 * 60_000,
      waitingSince: oldestQueuedAt(queued),
      now,
    });

  it('warns of a message queued for 2 min, the oldest of those queued', () => {
    expect(line([{ createdAt: now - 30_000 }, { createdAt: now - 2 * 60_000 }])).toBe(
      'Terminal not listening: your message has waited 2 min',
    );
  });

  it.each([
    ['the terminal received the message and works on it, so none is queued', []],
    ['a message was queued under a minute ago', [{ createdAt: now - 50_000 }]],
  ])('says nothing when %s', (_case, queued) => {
    expect(line(queued)).toBeNull();
  });
});
