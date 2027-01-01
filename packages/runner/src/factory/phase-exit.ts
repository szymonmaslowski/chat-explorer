import { constants } from 'node:os';
import type { ContainerExit } from '@chat-explorer/shared/factory.js';
import type { ContainerRuntime } from '../container-runtime.js';
import { containerExitOf } from './phase-failure.js';

const commandTimeoutMs = 30_000;

const signalNames = new Map(
  Object.entries(constants.signals).map(([name, number]) => [number, name]),
);

// Removes the container, if there is one by that name; "no such container" is no failure.
export const removeContainer = (runtime: ContainerRuntime, name: string) =>
  runtime.command(['rm', '--force', name], { timeoutMs: commandTimeoutMs }).then(() => {});

// The state the runtime keeps of a stopped container, or null when it can't say.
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

// A phase's container runs without `--rm`, so the runtime can still say why it stopped once its
// process has exited: whether it was killed for memory, and its exit code, from which a signal
// follows. It is removed then, whatever the reading gave.
export async function inspectAndRemove(
  runtime: ContainerRuntime,
  name: string,
  process: { code: number | null; signal: string | null; stderr: string },
  memoryLimit: string,
): Promise<ContainerExit> {
  const state = await readState(runtime, name)
    .catch(() => null)
    .finally(() => removeContainer(runtime, name));
  const code = state?.ExitCode ?? process.code;
  // A process killed by a signal exits with 128 plus its number.
  const signal =
    process.signal ?? (code !== null && code > 128 ? (signalNames.get(code - 128) ?? null) : null);
  return {
    ...containerExitOf(code, process.stderr),
    signal,
    outOfMemory: state?.OOMKilled === true,
    memoryLimit,
  };
}

// Phase containers a runner that stopped left behind, by the start every phase container's name
// has. A runner that starts runs no phase yet, so every one of them is left over.
export async function removeLeftoverPhaseContainers(runtime: ContainerRuntime, prefix: string) {
  const listed = await runtime.command(
    ['ps', '--all', '--filter', `name=^${prefix}`, '--format', '{{.Names}}'],
    { timeoutMs: commandTimeoutMs },
  );
  if (listed.code !== 0) return;
  const names = listed.output.split('\n').filter((name) => name.startsWith(prefix));
  for (const name of names) await removeContainer(runtime, name);
}
