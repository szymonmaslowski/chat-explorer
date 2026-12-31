import { constants } from 'node:os';
import type { ContainerExit } from '@chat-explorer/shared/factory.js';
import type { ContainerRuntime } from '../container-runtime.js';

// How many of the last lines of a phase's standard error its exit keeps.
const stderrLines = 10;
const stderrMaxLength = 2_000;

const commandTimeoutMs = 30_000;

const signalNames = new Map(
  Object.entries(constants.signals).map(([name, number]) => [number, name]),
);

const lastLines = (text: string) =>
  text.trim().split('\n').slice(-stderrLines).join('\n').slice(-stderrMaxLength);

// The container's state as the runtime keeps it after it stopped, or null when it can't say.
async function readState(runtime: ContainerRuntime, name: string) {
  const inspected = await runtime.command(['inspect', '--format', '{{json .State}}', name], {
    timeoutMs: commandTimeoutMs,
  });
  if (inspected.code !== 0) return null;
  try {
    return JSON.parse(inspected.output.trim()) as { ExitCode?: number; OOMKilled?: boolean };
  } catch {
    return null;
  }
}

// A phase's container runs without `--rm`, so the runtime can still say why it stopped: reads its
// state, then removes it, whatever the reading gave.
export async function inspectAndRemove(
  runtime: ContainerRuntime,
  name: string,
  process: { code: number | null; signal: string | null; stderr: string },
  memoryLimit: string | null,
): Promise<ContainerExit> {
  const state = await readState(runtime, name).finally(() =>
    runtime.command(['rm', '--force', name], { timeoutMs: commandTimeoutMs }),
  );
  const code = state?.ExitCode ?? process.code;
  // A process killed by a signal exits with 128 plus its number.
  const signal =
    process.signal ?? (code !== null && code > 128 ? (signalNames.get(code - 128) ?? null) : null);
  return {
    code,
    signal,
    outOfMemory: state?.OOMKilled === true,
    memoryLimit,
    stderrTail: lastLines(process.stderr),
  };
}

// A phase container a runner left behind, as one that stopped before reading it, would keep the
// next one with the same name from starting.
export async function removeLeftover(runtime: ContainerRuntime, name: string) {
  await runtime.command(['rm', '--force', name], { timeoutMs: commandTimeoutMs });
}

// A memory limit as the runner's config gives it, such as `6g` or `6656m`, in gigabytes.
export function memoryText(limit: string) {
  const match = /^(\d+(?:\.\d+)?)([bkmg]?)$/i.exec(limit.trim());
  if (!match) return limit;
  const exponents: Record<string, number> = { b: 0, k: 1, m: 2, g: 3, '': 0 };
  const bytes = Number(match[1]) * 1024 ** exponents[match[2]!.toLowerCase()]!;
  const gigabytes = Math.round((bytes / 1024 ** 3) * 10) / 10;
  return `${gigabytes} GB`;
}

// Why a container stopped, in words for a person.
export function exitReason(exit: ContainerExit) {
  if (exit.outOfMemory) {
    return `out of memory${exit.memoryLimit ? ` (${memoryText(exit.memoryLimit)} limit)` : ''}`;
  }
  const how = exit.signal
    ? `stopped by ${exit.signal}`
    : `exited with code ${exit.code ?? 'unknown'}`;
  return exit.stderrTail ? `${how}: ${exit.stderrTail}` : how;
}

export const hostSleptNote = 'The computer slept during the phase.';
