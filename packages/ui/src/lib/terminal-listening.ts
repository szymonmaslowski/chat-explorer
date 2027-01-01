import type { SessionStatus } from '@shared/types';

// How long a message may wait for the terminal session, and the session go without a wait for
// feedback open, before the page says it isn't listening.
export const notListeningAfterMs = 60_000;

// A message waits for the terminal while it is a queued submission: the terminal hasn't received it
// yet. One the terminal took, by waiting for feedback or mid-turn after a tool call, is in the
// fork's path and never counts, however long the terminal then works on it: its steps show it is.
// When the oldest of the fork's queued submissions was sent, or null when none is queued.
export function oldestQueuedAt(queued: readonly { createdAt: number }[]) {
  return queued.length > 0 ? Math.min(...queued.map(({ createdAt }) => createdAt)) : null;
}

// The line the page shows under a message the terminal session isn't picking up, or null. Only a
// fork the attached terminal answers, with a message queued for it longer than the limit, and a
// session that has had no wait for feedback open for longer than the limit.
export function terminalNotListening(input: {
  answeredByTerminal: boolean;
  sessionStatus: SessionStatus;
  notListeningSince: number | null;
  // When the oldest message still waiting for the terminal was sent (`oldestQueuedAt`); null when
  // none waits.
  waitingSince: number | null;
  now: number;
}) {
  const { notListeningSince, waitingSince, now } = input;
  if (!input.answeredByTerminal || input.sessionStatus === 'detached') return null;
  if (notListeningSince === null || waitingSince === null) return null;
  if (now - notListeningSince <= notListeningAfterMs) return null;
  if (now - waitingSince <= notListeningAfterMs) return null;
  return `Terminal not listening: your message has waited ${Math.floor((now - waitingSince) / 60_000)} min`;
}
