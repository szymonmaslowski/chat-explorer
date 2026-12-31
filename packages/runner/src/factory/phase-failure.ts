import type { ContainerExit } from '@chat-explorer/shared/factory.js';

// How many of the last lines of a phase's standard error its exit keeps.
const stderrLines = 10;
const stderrMaxLength = 2_000;

// What is known of a phase's container that stopped without answering, from its process alone: the
// exit code, and the end of what it wrote to its standard error.
export const containerExitOf = (code: number | null, stderr: string): ContainerExit => ({
  code,
  stderrTail: stderr.trim().split('\n').slice(-stderrLines).join('\n').slice(-stderrMaxLength),
  outOfMemory: false,
  signal: null,
  memoryLimit: null,
});

// A memory limit as the runner's config gives it, such as `6g` or `6656m`, in gigabytes.
export function memoryText(limit: string) {
  const match = /^(\d+(?:\.\d+)?)([bkmg]?)$/i.exec(limit.trim());
  if (!match) return limit;
  const powers: Record<string, number> = { '': 0, b: 0, k: 1, m: 2, g: 3 };
  const bytes = Number(match[1]) * 1024 ** powers[match[2]!.toLowerCase()]!;
  return `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB`;
}

// Why a container stopped, in words for a person.
export function exitReason(exit: ContainerExit) {
  if (exit.outOfMemory) {
    return `out of memory${exit.memoryLimit ? ` (${memoryText(exit.memoryLimit)} limit)` : ''}`;
  }
  const how = exit.signal
    ? `killed by ${exit.signal}`
    : exit.code === null
      ? 'stopped with no exit code'
      : `exited with code ${exit.code}`;
  return exit.stderrTail ? `${how}: ${exit.stderrTail}` : how;
}

export const hostSleptNote = 'The computer slept during the phase.';
