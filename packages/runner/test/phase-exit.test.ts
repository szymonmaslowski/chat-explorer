import { describe, expect, it } from 'vitest';
import type { CommandResult, ContainerRuntime } from '../src/container-runtime.js';
import { exitReason, inspectAndRemove, removeLeftover } from '../src/factory/phase-exit.js';
import { SleepWatch } from '../src/factory/sleep-watch.js';

// A container runtime that records the commands it is given and answers `inspect` as told.
function fakeRuntime(inspected: CommandResult) {
  const commands: string[][] = [];
  const runtime = {
    command: async (args: string[]) => {
      commands.push(args);
      return args[0] === 'inspect' ? inspected : { code: 0, output: '' };
    },
  } as unknown as ContainerRuntime;
  return { runtime, commands };
}

const state = (exitCode: number, outOfMemory: boolean) => ({
  code: 0,
  output: `${JSON.stringify({ ExitCode: exitCode, OOMKilled: outOfMemory })}\n`,
});

describe("a phase container's exit", () => {
  it('is read as out of memory, with its limit, before the container is removed', async () => {
    const { runtime, commands } = fakeRuntime(state(137, true));

    const exit = await inspectAndRemove(
      runtime,
      'chat-explorer-phase-fork1',
      { code: 137, signal: null, stderr: '' },
      '2g',
    );

    expect(exit).toEqual({
      code: 137,
      signal: 'SIGKILL',
      outOfMemory: true,
      memoryLimit: '2g',
      stderrTail: '',
    });
    expect(exitReason(exit)).toBe('out of memory (2 GB limit)');
    expect(commands.map((args) => args[0])).toEqual(['inspect', 'rm']);
  });

  it('is worded as its exit code with the last lines of its standard error', async () => {
    const { runtime } = fakeRuntime(state(1, false));
    const stderr = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');

    const exit = await inspectAndRemove(
      runtime,
      'chat-explorer-phase-fork1',
      { code: 1, signal: null, stderr: `${stderr}\n` },
      '6g',
    );

    expect(exit.stderrTail.split('\n')).toEqual(
      Array.from({ length: 10 }, (_, index) => `line ${index + 3}`),
    );
    expect(exitReason(exit)).toBe(`exited with code 1: ${exit.stderrTail}`);
  });

  it('removes the container even when the runtime cannot say why it stopped', async () => {
    const { runtime, commands } = fakeRuntime({ code: 1, output: 'No such object' });

    const exit = await inspectAndRemove(
      runtime,
      'chat-explorer-phase-fork1',
      { code: 2, signal: null, stderr: '' },
      null,
    );

    expect(exit).toMatchObject({ code: 2, outOfMemory: false });
    expect(commands).toContainEqual(['rm', '--force', 'chat-explorer-phase-fork1']);
  });

  it('leaves no container behind from a runner that stopped before removing it', async () => {
    const { runtime, commands } = fakeRuntime(state(0, false));

    await removeLeftover(runtime, 'chat-explorer-phase-fork1');

    expect(commands).toEqual([['rm', '--force', 'chat-explorer-phase-fork1']]);
  });
});

describe('the sleep watch', () => {
  it('tells a sleep from a late timer by how far the clock jumped between ticks', () => {
    const clock = { now: 0 };
    const watch = new SleepWatch(10_000, () => clock.now);

    clock.now += 12_000;
    watch.tick();
    const afterLateTick = watch.slept;
    clock.now += 5 * 60_000;
    watch.tick();

    expect(afterLateTick).toBe(false);
    expect(watch.slept).toBe(true);
  });

  it('counts a sleep that ended since the last tick when it stops', () => {
    const clock = { now: 0 };
    const watch = new SleepWatch(10_000, () => clock.now);
    clock.now += 10 * 60_000;

    expect(watch.stop()).toBe(true);
  });
});
