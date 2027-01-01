import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContainerExit } from '@chat-explorer/shared/factory.js';
import { claudeCodeEngine } from '../src/claude-engine.js';
import type { ContainerRuntime } from '../src/container-runtime.js';
import { noHosts, type EngineRun, type PhaseRunSpec } from '../src/engine.js';
import { removeLeftoverPhaseContainers } from '../src/factory/phase-exit.js';
import { exitReason } from '../src/factory/phase-failure.js';

const name = 'chat-explorer-phase-fork000001';

interface FakeContainer {
  running: boolean;
  state: { ExitCode: number; OOMKilled: boolean };
}

// A container runtime as Docker behaves: a container stays once it stops unless it ran with `--rm`,
// a second one by a name in use is refused, and `inspect` reads a stopped one's state.
function fakeRuntime() {
  const containers = new Map<string, FakeContainer>();
  const started: { name: string; refused: boolean }[] = [];
  const processes = new Map<
    string,
    { child: ChildProcessWithoutNullStreams; removeOnExit: boolean }
  >();
  let inspectFails = false;
  const child = () => {
    const process = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      kill: (signal: string) => {
        process.exitCode = null;
        process.emit('exit', null, signal);
        return true;
      },
    });
    return process as unknown as ChildProcessWithoutNullStreams & { exitCode: number | null };
  };
  const runtime = {
    command: async (args: string[]) => {
      const target = args.at(-1)!;
      if (args[0] === 'rm') {
        containers.delete(target);
        return { code: 0, output: '' };
      }
      if (args[0] === 'inspect') {
        const container = containers.get(target);
        return container && !inspectFails
          ? { code: 0, output: `${JSON.stringify(container.state)}\n` }
          : { code: 1, output: `Error: No such object: ${target}` };
      }
      if (args[0] === 'ps') return { code: 0, output: [...containers.keys()].join('\n') };
      return { code: 0, output: '' };
    },
    start: (args: string[]) => {
      const container = args[args.indexOf('--name') + 1]!;
      const process = child();
      const refused = containers.has(container);
      started.push({ name: container, refused });
      if (refused) {
        setTimeout(() => {
          (process.stderr as PassThrough).write(
            `Conflict. The container name "/${container}" is already in use`,
          );
          process.emit('exit', 125, null);
        });
        return process;
      }
      containers.set(container, { running: true, state: { ExitCode: 0, OOMKilled: false } });
      processes.set(container, { child: process, removeOnExit: args.includes('--rm') });
      return process;
    },
    kill: (container: string) => {
      const running = containers.get(container);
      if (running) running.state = { ExitCode: 137, OOMKilled: false };
    },
  } as unknown as ContainerRuntime;
  // The container's process ends, as the runtime saw it end.
  const exit = (container: string, state: FakeContainer['state']) => {
    const { child: process, removeOnExit } = processes.get(container)!;
    containers.set(container, { running: false, state });
    if (removeOnExit) containers.delete(container);
    process.emit('exit', state.ExitCode, null);
  };
  return {
    runtime,
    containers,
    started,
    exit,
    childOf: (container: string) => processes.get(container)!.child,
    failInspect: () => (inspectFails = true),
    leaveStopped: (container: string) =>
      containers.set(container, { running: false, state: { ExitCode: 0, OOMKilled: false } }),
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'phase-containers-'));
  roots.push(root);
  const fake = fakeRuntime();
  const engine = claudeCodeEngine({
    image: () => 'chat-explorer-claude:test',
    port: 4517,
    toolsPort: 4518,
    forksPath: join(root, 'forks'),
    workspacesPath: join(root, 'workspaces'),
    filesPath: join(root, 'files'),
    egressPath: join(root, 'egress'),
    codingLimits: { memory: '2g', processes: 1024, cpus: 2 },
    oauthToken: () => 'token',
    runtime: fake.runtime,
  });
  const phase = (role: PhaseRunSpec['role']): PhaseRunSpec => ({
    forkId: 'fork000001',
    explorationId: 'chat000001',
    role,
    model: 'opus',
    sessionId: 'session-1',
    resume: false,
    network: noHosts,
    signing: null,
    tmpFiles: {},
  });
  return { ...fake, engine, phase };
}

const exitOf = (run: EngineRun) =>
  new Promise<{ code: number | null; error?: string; exit?: ContainerExit }>((resolve) =>
    run.onExit(resolve),
  );

describe("a factory phase's container", () => {
  it('lets the next phase start under the same name once one has stopped, as the checklist runs them', async () => {
    const { engine, phase, exit, started, containers } = setup();
    const builder = await engine.startPhase!(phase('builder'));
    const builderExited = exitOf(builder);
    exit(name, { ExitCode: 0, OOMKilled: false });
    await builderExited;

    const reviewer = await engine.startPhase!(phase('reviewer'));
    const reviewerExited = exitOf(reviewer);
    exit(name, { ExitCode: 0, OOMKilled: false });
    await reviewerExited;

    expect(started).toEqual([
      { name, refused: false },
      { name, refused: false },
    ]);
    expect(containers.has(name)).toBe(false);
  });

  it.each([
    ['out of memory', { ExitCode: 137, OOMKilled: true }, true, 'out of memory (2 GB limit)'],
    ['a signal', { ExitCode: 137, OOMKilled: false }, false, 'killed by SIGKILL'],
  ])(
    'reads %s from the runtime before removing the container, worded for a person',
    async (_, state, outOfMemory, reason) => {
      const { engine, phase, exit, containers } = setup();
      const builder = await engine.startPhase!(phase('builder'));
      const exited = exitOf(builder);

      exit(name, state);
      const result = await exited;

      expect(result.exit).toMatchObject({
        code: 137,
        outOfMemory,
        signal: 'SIGKILL',
        memoryLimit: '2g',
      });
      expect(exitReason(result.exit!)).toBe(reason);
      expect(containers.has(name)).toBe(false);
    },
  );

  it('removes the container even when the runtime cannot read its state', async () => {
    const { engine, phase, exit, containers, failInspect } = setup();
    const builder = await engine.startPhase!(phase('builder'));
    const exited = exitOf(builder);
    failInspect();

    exit(name, { ExitCode: 1, OOMKilled: false });
    const result = await exited;

    expect(result.exit).toMatchObject({ code: 1, outOfMemory: false });
    expect(containers.has(name)).toBe(false);
  });

  it('removes the container once killed', async () => {
    const { engine, phase, containers } = setup();
    const builder = await engine.startPhase!(phase('builder'));
    const exited = exitOf(builder);

    builder.stop({ immediately: true });
    await exited;

    expect(containers.has(name)).toBe(false);
  });

  it('removes the container when its process fails to start', async () => {
    const { engine, phase, containers, childOf } = setup();
    const builder = await engine.startPhase!(phase('builder'));
    const exited = exitOf(builder);

    childOf(name).emit('error', new Error('spawn docker ENOENT'));
    const result = await exited;

    expect(result).toMatchObject({ code: null, error: 'spawn docker ENOENT' });
    expect(containers.has(name)).toBe(false);
  });

  it('removes a container a crashed runner left before the next phase starts', async () => {
    const { engine, phase, started, leaveStopped } = setup();
    leaveStopped(name);

    await engine.startPhase!(phase('builder'));

    expect(started).toEqual([{ name, refused: false }]);
  });

  it("removes every phase container left when a runner starts, and no one else's", async () => {
    const { runtime, containers, leaveStopped } = setup();
    leaveStopped(name);
    leaveStopped('chat-explorer-phase-fork000002');
    leaveStopped('chat-explorer-run-fork000001');

    await removeLeftoverPhaseContainers(runtime, 'chat-explorer-phase-');

    expect([...containers.keys()]).toEqual(['chat-explorer-run-fork000001']);
  });
});
