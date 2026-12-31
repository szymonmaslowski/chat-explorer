import { afterEach, describe, expect, it } from 'vitest';
import { RunnerClient } from '@chat-explorer/runner/client.js';
import type {
  Engine,
  EngineEvent,
  PhaseRunSpec,
  ScanRequest,
} from '@chat-explorer/runner/engine.js';
import { resumeNote } from '@chat-explorer/runner/factory/factory-worker.js';
import { Runner } from '@chat-explorer/runner/runner.js';
import { defaultCodingLimits } from '@chat-explorer/runner/runner-config.js';
import type { ContainerExit } from '@chat-explorer/shared/factory.js';
import { factoryMessagePrefix } from '../src/store/store.js';
import { createTestApp, seedConversation, testMachineToken } from './helpers.js';

interface FakePhase {
  spec: PhaseRunSpec;
  sent: string[];
  stopped: boolean;
  killed: boolean;
}

const sha = (index: number) => index.toString(16).padStart(40, '0');

// A scripted reply, a phase that hangs, or one whose container stops without answering, with the
// exit code and standard error its process gives.
type Reply =
  | string
  | 'hang'
  | { reply: string; then: () => void }
  // `exit.exit`: what the container runtime said of the container, as the engine reads it;
  // `sleptMs`: how long the host slept while the phase ran.
  | { exit: { code: number | null; error?: string; exit?: ContainerExit }; sleptMs?: number };

// Phases that answer each message with the next scripted reply, or with none when the script says
// to hang, as a phase still working does. The workspace's one repository moves to a new head with
// each Builder reply, as a Builder that commits; a reply's `then` can change it too.
function fakeFactoryEngine(replies: Reply[]) {
  const phases: FakePhase[] = [];
  const scans: ScanRequest[] = [];
  // `scanError`: set, the next scans fail with it, as a scan container that fails.
  const workspace: { head: number; scanError: string | null } = { head: 1, scanError: null };
  const engine: Engine = {
    complete: async () => 'topic',
    start: () => {
      throw new Error('No fork runs in these tests.');
    },
    async scanWorkspace(request) {
      scans.push(request);
      if (workspace.scanError) throw new Error(workspace.scanError);
      const head = sha(workspace.head);
      return {
        snapshot: sha(100),
        repos: [
          {
            path: 'app',
            head,
            base: request.previous?.[0]?.base ?? head,
            diffFrom: request.previous?.[0]?.base ?? head,
            roundFrom: null,
            branch: 'main',
            clean: true,
            uncommitted: null,
            remotes: [],
            changes: [{ path: 'app/a.ts', ranges: [[1, 2]], nameOnly: false, untracked: false }],
            moreChanges: 0,
          },
        ],
        removed: [],
        outside: { changes: [], moreChanges: 0, diff: '' },
      };
    },
    startPhase(spec) {
      const listeners: ((event: EngineEvent) => void)[] = [];
      const exitListeners: ((result: {
        code: number | null;
        error?: string;
        exit?: ContainerExit;
      }) => void)[] = [];
      const phase: FakePhase = { spec, sent: [], stopped: false, killed: false };
      phases.push(phase);
      const exit = () =>
        setTimeout(() => exitListeners.forEach((listener) => listener({ code: 0 })));
      return {
        send: (text) => {
          phase.sent.push(text);
          // The engine names its session as each turn starts.
          listeners.forEach((listener) =>
            listener({ type: 'session', sessionId: spec.sessionId, model: 'opus' }),
          );
          // What the phase does, for its transcript.
          const work: EngineEvent[] = [
            { type: 'text', text: 'Looking at the task.' },
            { type: 'tool', name: 'Bash', summary: 'Running pnpm test', id: 'toolu_1' },
            { type: 'tool-result', text: 'Tests 3 passed', failed: false, toolUseId: 'toolu_1' },
          ];
          work.forEach((event) => listeners.forEach((listener) => listener(event)));
          const next = replies.shift();
          if (next === undefined || next === 'hang') return;
          if (typeof next !== 'string' && 'exit' in next) {
            const { exit } = next;
            // The host slept this long while the phase ran, as its wall clock shows.
            sleepClock.offset += next.sleptMs ?? 0;
            setTimeout(() => exitListeners.forEach((listener) => listener(exit)));
            return;
          }
          const reply = typeof next === 'string' ? next : next.reply;
          if (spec.role === 'builder') workspace.head += 1;
          if (typeof next !== 'string') next.then();
          setTimeout(() => {
            listeners.forEach((listener) =>
              listener({
                type: 'turn-finished',
                answer: reply,
                failed: false,
                contextWindow: null,
              }),
            );
          });
        },
        onEvent: (listener) => listeners.push(listener),
        onExit: (listener) => exitListeners.push(listener),
        allowHosts: () => {},
        stop: (options) => {
          phase.stopped = true;
          if (options?.immediately) phase.killed = true;
          exit();
        },
      };
    },
  };
  return { engine, phases, scans, workspace };
}

const until = async (condition: () => boolean, timeoutMs = 3_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const builderReply = (answers: object[] = []) =>
  JSON.stringify({ summary: 'Built the button', checks: 'unit: 3 passed', answers });

const finding = {
  id: 'f1',
  path: 'app/a.ts',
  startLine: 1,
  line: 2,
  severity: 'nit',
  body: 'Name it saveButton',
  suggestion: 'saveButton',
};

const runners: Runner[] = [];
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
});

// How far a sleep put the phases' wall clock ahead of the timers.
const sleepClock = { offset: 0 };
afterEach(() => (sleepClock.offset = 0));

function setup(replies: Reply[]) {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  context.store.setForkCoding(conversation.mainForkId, true);
  const client = (runnerId: string) =>
    new RunnerClient('http://127.0.0.1:4999', testMachineToken, runnerId, async (url, init) =>
      context.app.request(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init.headers)), host: '127.0.0.1:4999' },
      }),
    );
  const fake = fakeFactoryEngine(replies);
  const makeRunner = (runnerId = 'runner-test') => {
    const runner = new Runner({
      client: client(runnerId),
      engine: fake.engine,
      config: {
        path: '/runner/config.json',
        coding: { enabled: true, ...defaultCodingLimits, allowedHosts: null, credentials: [] },
        localBackend: true,
        autonomousForksPerHour: 5,
        reviewApp: null,
      },
      toolsUrl: 'http://tools',
      maxParallel: 2,
      timings: { claimWaitMs: 50, heartbeatMs: 20, retryMs: 10 },
      factory: { workspaceOf: () => '/workspace', now: () => Date.now() + sleepClock.offset },
    });
    runners.push(runner);
    return runner;
  };
  const factory = context.runs.factory;
  const run = () => factory.latestRun(conversation.mainForkId)!;
  const lastMessage = () => context.store.readFork(conversation.mainForkId).messages.at(-1)!;
  return { ...context, ...conversation, ...fake, makeRunner, factory, run, lastMessage };
}

describe('a factory run driven by the runner', () => {
  it('builds, reviews with a finding, fixes, is approved and ends Done with a message', async () => {
    const { makeRunner, factory, mainForkId, run, phases, lastMessage } = setup([
      builderReply(),
      JSON.stringify({
        verdict: 'changes_requested',
        summary: 'One nit',
        previous: [],
        findings: [finding],
      }),
      builderReply([{ findingId: 'f1', status: 'fixed', note: 'Renamed' }]),
      JSON.stringify({
        verdict: 'approved',
        summary: 'Ready',
        previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
        findings: [],
      }),
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    expect(phases.map((phase) => [phase.spec.role, phase.spec.resume])).toEqual([
      ['builder', false],
      ['reviewer', false],
      ['builder', true],
      ['reviewer', true],
    ]);
    expect(phases[0]!.sent[0]).toContain('Add a save button');
    expect(phases[2]!.sent[0]).toContain('Name it saveButton');
    expect(phases[3]!.sent[0]).toContain('"note": "Renamed"');
    expect(run()).toMatchObject({ round: 2, progress: { doneScan: { repos: [{ path: 'app' }] } } });
    expect(lastMessage().text.startsWith(factoryMessagePrefix)).toBe(true);
  });

  it('tells each scan the heads the last review saw, for the round to diff from', async () => {
    const { makeRunner, factory, mainForkId, run, scans } = setup([
      builderReply(),
      JSON.stringify({
        verdict: 'changes_requested',
        summary: 'One nit',
        previous: [],
        findings: [finding],
      }),
      builderReply([{ findingId: 'f1', status: 'fixed', note: 'Renamed' }]),
      JSON.stringify({
        verdict: 'approved',
        summary: 'Ready',
        previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
        findings: [],
      }),
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    expect(scans.map((scan) => scan.reviewed)).toEqual([
      null,
      null,
      [{ path: 'app', head: sha(2) }],
      [{ path: 'app', head: sha(3) }],
    ]);
  });

  it('records each phase with its message, input, output and transcript across a run to Done', async () => {
    const { makeRunner, factory, mainForkId, run } = setup([
      builderReply(),
      JSON.stringify({
        verdict: 'changes_requested',
        summary: 'One nit',
        previous: [],
        findings: [finding],
      }),
      builderReply([{ findingId: 'f1', status: 'fixed', note: 'Renamed' }]),
      JSON.stringify({
        verdict: 'approved',
        summary: 'Ready',
        previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
        findings: [],
      }),
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    const { phases } = factory.runDetail(run().id);
    expect(
      phases.map((phase) => [phase.role, phase.state, phase.round, phase.outcome, phase.model]),
    ).toEqual([
      ['builder', 'building', 0, 'answered', 'opus'],
      ['reviewer', 'reviewing', 1, 'answered', 'opus'],
      ['builder', 'fixing', 1, 'answered', 'opus'],
      ['reviewer', 'reviewing', 2, 'answered', 'opus'],
    ]);
    expect(phases[0]).toMatchObject({
      message: expect.stringContaining('Add a save button'),
      report: { summary: 'Built the button' },
      afterScan: { repos: [{ path: 'app', head: sha(2) }] },
      endedAt: expect.any(Number),
    });
    expect(phases[1]).toMatchObject({
      inputScan: { repos: [{ path: 'app', head: sha(2), changes: [{ path: 'app/a.ts' }] }] },
      report: { verdict: 'changes_requested', findings: [{ id: 'f1' }] },
    });
    expect(
      factory
        .transcript(phases[2]!.id, 0, 10)
        .entries.map((entry) => [entry.kind, entry.toolName, entry.stepId, entry.text]),
    ).toEqual([
      ['text', null, null, 'Looking at the task.'],
      ['tool', 'Bash', 'toolu_1', 'Running pnpm test'],
      ['tool-result', null, 'toolu_1', 'Tests 3 passed'],
    ]);
  });

  it('records a phase whose reply was not the JSON twice as failed, with why', async () => {
    const { makeRunner, factory, mainForkId, run } = setup(['Done!', 'Still prose']);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(factory.runDetail(run().id).phases).toMatchObject([
      {
        role: 'builder',
        outcome: 'failed',
        failure: expect.stringMatching(/JSON asked for, twice/),
      },
    ]);
  });

  it("reports a phase's transcript while the phase still works", async () => {
    const { makeRunner, factory, mainForkId, run } = setup(['hang']);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    const transcript = () => {
      const phase = factory.runDetail(run().id).phases[0];
      return phase ? factory.transcript(phase.id, 0, 10).entries : [];
    };
    await until(() => transcript().length === 3);

    expect(factory.runDetail(run().id).phases[0]).toMatchObject({ outcome: null, endedAt: null });
  });

  it('records out of memory from the container runtime, worded with the limit', async () => {
    const exit: ContainerExit = {
      code: 137,
      stderrTail: '',
      outOfMemory: true,
      signal: 'SIGKILL',
      memoryLimit: '2g',
    };
    const { makeRunner, factory, mainForkId, run } = setup([{ exit: { code: 137, exit } }]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    const failure =
      "The Builder's container stopped before it answered: out of memory (2 GB limit).";
    expect(factory.runDetail(run().id).phases).toMatchObject([{ failure, exit }]);
    expect(run().progress.stopDetail).toBe(failure);
  });

  it('records why a phase failed whose container stopped without answering, in words and as facts', async () => {
    const { makeRunner, factory, mainForkId, run } = setup([
      { exit: { code: 1, error: 'npm warn old lockfile\nError: cannot find module' } },
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    const failure =
      "The Builder's container stopped before it answered: exited with code 1: npm warn old lockfile\nError: cannot find module.";
    expect(factory.runDetail(run().id).phases).toMatchObject([
      {
        outcome: 'failed',
        failure,
        exit: { code: 1, stderrTail: 'npm warn old lockfile\nError: cannot find module' },
        hostSlept: false,
      },
    ]);
    expect(run().progress.stopDetail).toBe(failure);
  });

  it('keeps the reply of a Builder phase that answered when the scan after it fails', async () => {
    let failScans = () => {};
    const { makeRunner, factory, mainForkId, run, workspace } = setup([
      { reply: builderReply(), then: () => failScans() },
    ]);
    failScans = () => (workspace.scanError = 'The workspace scan failed: disk full');
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(factory.runDetail(run().id).phases).toMatchObject([
      {
        role: 'builder',
        outcome: 'answered',
        failure: null,
        report: { summary: 'Built the button' },
        afterScan: null,
      },
    ]);
    expect(run()).toMatchObject({
      stopReason: 'failed',
      progress: { stopDetail: 'The workspace scan failed: disk full' },
    });
  });

  it('records a phase the fork stopped as cancelled, with its reason', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup(['hang']);
    factory.start(mainForkId, 'Add a save button');
    makeRunner().start();
    await until(() => phases.length === 1);

    factory.requestStop(mainForkId, 'Wrong task');
    await until(() => run().state === 'stopped');

    expect(factory.runDetail(run().id).phases).toMatchObject([
      { role: 'builder', outcome: 'cancelled', failure: 'Wrong task' },
    ]);
  });

  it('stops failed, with no Done state, when a head moves after the approving review', async () => {
    let moveHead = () => {};
    const { makeRunner, factory, mainForkId, run, workspace } = setup([
      builderReply(),
      {
        reply: JSON.stringify({
          verdict: 'approved',
          summary: 'Ready',
          previous: [],
          findings: [],
        }),
        then: () => moveHead(),
      },
    ]);
    moveHead = () => (workspace.head += 1);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(run()).toMatchObject({
      stopReason: 'failed',
      progress: { doneScan: null, stopDetail: expect.stringMatching(/app moved/) },
    });
  });

  it('gives the Builder one retry for a reply that is not the JSON, then stops failed', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup(['Done!', 'Still prose']);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(phases[0]!.sent).toHaveLength(2);
    expect(run()).toMatchObject({ stopReason: 'failed' });
  });

  it('kills the phase and ends Stopped when the fork stops the run mid-phase', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup(['hang']);
    factory.start(mainForkId, 'Add a save button');
    makeRunner().start();
    await until(() => phases.length === 1);

    factory.requestStop(mainForkId, 'Wrong task');
    await until(() => run().state === 'stopped');

    expect(phases[0]).toMatchObject({ killed: true });
    expect(run()).toMatchObject({
      stopReason: 'cancelled',
      progress: { stopDetail: 'Wrong task' },
    });
  });

  it('resumes the interrupted phase in its session when another runner takes over', async () => {
    const { makeRunner, factory, mainForkId, run, phases, clock } = setup(['hang', builderReply()]);
    factory.start(mainForkId, 'Add a save button');
    const first = makeRunner('runner-a');
    first.start();
    await until(() => phases.length === 1 && phases[0]!.sent.length === 1);
    await first.stop();
    clock.now += 61_000;

    makeRunner('runner-b').start();
    await until(() => run().state === 'reviewing');

    expect(phases[1]!.spec).toMatchObject({
      role: 'builder',
      resume: true,
      sessionId: phases[0]!.spec.sessionId,
    });
    expect(phases[0]).toMatchObject({ killed: true });
  });
});

describe('a phase whose container stops before it answers', () => {
  const approve = JSON.stringify({
    verdict: 'approved',
    summary: 'Ready',
    previous: [],
    findings: [],
  });
  // Each container the phases ran in: its role, whether it resumed a session, and which.
  const containers = (phases: FakePhase[]) =>
    phases.map((phase) => [phase.spec.role, phase.spec.resume, phase.spec.sessionId]);

  it('goes on once in its session after the host slept, and the run reaches Done', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 137, error: 'Killed' }, sleptMs: 10 * 60_000 },
      builderReply(),
      approve,
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    const session = phases[0]!.spec.sessionId;
    expect(containers(phases).slice(0, 2)).toEqual([
      ['builder', false, session],
      ['builder', true, session],
    ]);
    expect(phases[1]!.sent).toEqual([resumeNote]);
    expect(factory.runDetail(run().id).phases[0]).toMatchObject({
      outcome: 'answered',
      resumedAfter: 'the computer slept during the phase',
      hostSlept: true,
    });
  });

  it('goes on once after an exit with code 0 and nothing on its standard error', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 0 } },
      builderReply(),
      approve,
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    expect(containers(phases).map(([role, resume]) => [role, resume])).toEqual([
      ['builder', false],
      ['builder', true],
      ['reviewer', false],
    ]);
  });

  it('stops the run failed, with both reasons, when the resumed phase stops too', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 0 } },
      { exit: { code: null } },
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(phases).toHaveLength(2);
    expect(run()).toMatchObject({
      stopReason: 'failed',
      progress: {
        stopDetail:
          "The Builder's container stopped before it answered, twice: first exited with code 0; then stopped with no exit code.",
      },
    });
  });

  // What the container runtime said of a container a signal stopped, killed for memory or not.
  const killed = (code: number | null, outOfMemory: boolean): ContainerExit => ({
    code,
    stderrTail: '',
    outOfMemory,
    signal: 'SIGKILL',
    memoryLimit: '2g',
  });

  it('fails at once, with no resume, when the kernel killed it for memory, even after a sleep', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 137, exit: killed(137, true) }, sleptMs: 10 * 60_000 },
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(phases).toHaveLength(1);
    expect(run().progress.stopDetail).toBe(
      "The Builder's container stopped before it answered: out of memory (2 GB limit). The computer slept during the phase.",
    );
  });

  it('fails at once, with no resume, when a signal stopped it with no exit code and no sleep', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: null, exit: killed(null, false) } },
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(phases).toHaveLength(1);
    expect(run().progress.stopDetail).toBe(
      "The Builder's container stopped before it answered: killed by SIGKILL.",
    );
  });

  it('goes on once after a signal stopped it while the host slept', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 137, exit: killed(137, false) }, sleptMs: 10 * 60_000 },
      builderReply(),
      approve,
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    expect(phases.map((phase) => [phase.spec.role, phase.spec.resume])).toEqual([
      ['builder', false],
      ['builder', true],
      ['reviewer', false],
    ]);
  });

  it('fails at once, with no resume, when the container exits with an error code and stderr', async () => {
    const { makeRunner, factory, mainForkId, run, phases } = setup([
      { exit: { code: 1, error: 'Error: cannot find module' } },
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'stopped');

    expect(phases).toHaveLength(1);
    expect(run().progress.stopDetail).toBe(
      "The Builder's container stopped before it answered: exited with code 1: Error: cannot find module.",
    );
  });

  it('keeps why it went on in the phase record, and marks it in the transcript', async () => {
    const { makeRunner, factory, mainForkId, run } = setup([
      { exit: { code: 0 } },
      builderReply(),
      approve,
    ]);
    factory.start(mainForkId, 'Add a save button');

    makeRunner().start();
    await until(() => run().state === 'done');

    const [building] = factory.runDetail(run().id).phases;
    expect(building).toMatchObject({ resumedAfter: 'exited with code 0', outcome: 'answered' });
    expect(
      factory.transcript(building!.id, 0, 20).entries.map((entry) => [entry.kind, entry.text]),
    ).toEqual([
      ['text', 'Looking at the task.'],
      ['tool', 'Running pnpm test'],
      ['tool-result', 'Tests 3 passed'],
      ['resumed', 'Resumed after: exited with code 0'],
      ['text', 'Looking at the task.'],
      ['tool', 'Running pnpm test'],
      ['tool-result', 'Tests 3 passed'],
    ]);
  });
});
