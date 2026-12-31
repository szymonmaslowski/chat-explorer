import type { ContainerExit } from '@chat-explorer/shared/factory.js';

// How many of the last lines of a phase's standard error its exit keeps.
const stderrLines = 10;
const stderrMaxLength = 2_000;

// What is known of a phase's container that stopped without answering, from its process: the exit
// code, and the end of what it wrote to its standard error.
export const containerExitOf = (code: number | null, stderr: string): ContainerExit => ({
  code,
  stderrTail: stderr.trim().split('\n').slice(-stderrLines).join('\n').slice(-stderrMaxLength),
});

// Why a container stopped, in words for a person.
export function exitReason(exit: ContainerExit) {
  const how = exit.code === null ? 'stopped with no exit code' : `exited with code ${exit.code}`;
  return exit.stderrTail ? `${how}: ${exit.stderrTail}` : how;
}

export const hostSleptNote = 'The computer slept during the phase.';
