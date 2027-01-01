import type { SessionStatus } from '@shared/types';

// How long the terminal session may go without a wait for feedback open, while a message waits
// for it, before the page says it isn't listening.
export const notListeningAfterMs = 60_000;

const waitedFor = (ms: number) =>
  ms < 60_000 ? 'less than a minute' : `${Math.floor(ms / 60_000)} min`;

// The line the page shows under a message the terminal session isn't picking up, or null. Only a
// fork the attached terminal answers, with a message of the user's waiting, and a session that has
// had no wait for feedback open for longer than the limit: a session busy with a turn it took up
// less than that ago is left to work.
export function terminalNotListening(input: {
  answeredByTerminal: boolean;
  sessionStatus: SessionStatus;
  notListeningSince: number | null;
  // When the oldest message still waiting for an answer was sent; null when none waits.
  waitingSince: number | null;
  now: number;
}) {
  const { notListeningSince, waitingSince, now } = input;
  if (!input.answeredByTerminal || input.sessionStatus === 'detached') return null;
  if (notListeningSince === null || waitingSince === null) return null;
  if (now - notListeningSince <= notListeningAfterMs) return null;
  return `Terminal not listening: your message has waited ${waitedFor(Math.max(0, now - waitingSince))}`;
}
