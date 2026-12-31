import { describe, expect, it } from 'vitest';
import type { FactoryRun, WorkspaceScan } from '@chat-explorer/shared/factory.js';
import { endMessage, factoryLeaseMs } from '../src/store/factory.js';
import { factoryMessagePrefix } from '../src/store/store.js';
import { createTestApp, seedConversation, testMachineToken } from './helpers.js';

const sha = (digit: string) => digit.repeat(40);

const scan = (clean = true): WorkspaceScan => ({
  snapshot: sha('a'),
  repos: [
    {
      path: 'app',
      head: sha('b'),
      base: sha('c'),
      clean,
      uncommitted: clean ? null : 'f'.repeat(64),
      remotes: [],
    },
  ],
  removed: [],
  takenAt: 1,
});

const builtEvent = {
  type: 'built' as const,
  report: { summary: 'Built it', checks: 'unit: 4 passed', answers: [] },
  scan: scan(),
};

const approvingReview = {
  type: 'reviewed' as const,
  report: { verdict: 'approved' as const, summary: 'All good', previous: [], findings: [] },
};

function setup() {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  context.store.setForkCoding(conversation.mainForkId, true);
  const runner = async (path: string, json: object) => {
    const response = await context.request(`/api/runner/${path}`, {
      method: 'POST',
      json,
      headers: { authorization: `Bearer ${testMachineToken}` },
    });
    return { status: response.status, body: await response.json() };
  };
  const factory = context.runs.factory;
  const lastMessage = () => context.store.readFork(conversation.mainForkId).messages.at(-1)!;
  return { ...context, ...conversation, runner, factory, lastMessage };
}

// A run driven through build and an approving review to Done, as the runner reports it.
function doneRun(context: ReturnType<typeof setup>, doneScan = scan()) {
  const { factory, mainForkId } = context;
  const run = factory.start(mainForkId, 'Add a button');
  const lease = factory.claim(run.id, 'runner-a')!;
  factory.report(run.id, lease.leaseId, { type: 'start-scanned', scan: scan() });
  factory.report(run.id, lease.leaseId, builtEvent);
  factory.report(run.id, lease.leaseId, approvingReview);
  return factory.report(run.id, lease.leaseId, { type: 'done-scanned', scan: doneScan });
}

describe('starting a factory run', () => {
  it('refuses a fork without coding', () => {
    const { factory, store, mainForkId } = setup();
    store.setForkCoding(mainForkId, false);

    expect(() => factory.start(mainForkId, 'Add a button')).toThrow(/coding fork/);
  });

  it('refuses a second run while one is active', () => {
    const { factory, mainForkId } = setup();
    factory.start(mainForkId, 'Add a button');

    expect(() => factory.start(mainForkId, 'Another')).toThrow(/already active/);
  });

  it.each([
    [false, ['builder']],
    [true, []],
  ])('with fresh %s keeps the phase sessions %j', (fresh, roles) => {
    const { factory, mainForkId } = setup();
    const first = factory.start(mainForkId, 'One');
    const lease = factory.claim(first.id, 'runner-a')!;
    factory.recordSession(first.id, lease.leaseId, 'builder', crypto.randomUUID());
    factory.report(first.id, lease.leaseId, { type: 'stop', reason: 'cancelled' });

    const second = factory.start(mainForkId, 'Two', { fresh });

    expect(Object.keys(factory.claim(second.id, 'runner-a')!.sessions)).toEqual(roles);
  });
});

describe('claiming a factory run', () => {
  it('waits until the turn that started it ends and its container lets go', () => {
    const { factory, runs, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Use the factory');
    const forkLease = runs.claim(mainForkId, 'runner-a')!;
    const run = factory.start(mainForkId, 'Add a button');

    const midTurn = factory.claim(run.id, 'runner-a');
    runs.release(mainForkId, forkLease.leaseId);
    const after = factory.claim(run.id, 'runner-a');

    expect(midTurn).toBeNull();
    expect(after).toMatchObject({ run: { id: run.id } });
  });

  it("goes ahead while the fork's container mounts the workspace read-only", async () => {
    const { factory, runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'How is it going?');
    const run = factory.start(mainForkId, 'Add a button');
    const forkLease = (await runner('claim', { runnerId: 'runner-a' })).body.lease;

    const beforeContext = factory.claim(run.id, 'runner-b');
    await runner(`forks/${mainForkId}/context`, { leaseId: forkLease.leaseId, resume: false });
    const afterContext = factory.claim(run.id, 'runner-b');

    expect(beforeContext).toBeNull();
    expect(afterContext).toMatchObject({ run: { id: run.id } });
  });

  it('refuses to start in a fork a terminal session answers', () => {
    const { factory, runs, store, explorationId, mainForkId } = setup();
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, mainForkId, 'Use the factory');
    runs.claimForShim(explorationId, 'shim-a');

    expect(() => factory.start(mainForkId, 'Add a button')).toThrow(/terminal session/);
  });
});

describe('the end of a factory run', () => {
  it('adds a message under the factory header to the fork once Done, and leaves no run active', () => {
    const context = setup();

    const run = doneRun(context);

    expect(run).toMatchObject({ state: 'done', round: 1 });
    expect(context.lastMessage()).toMatchObject({ role: 'user' });
    expect(context.lastMessage().text.startsWith(factoryMessagePrefix)).toBe(true);
    expect(context.factory.activeRun(context.mainForkId)).toBeNull();
  });

  it('carries the reason and the open findings when it stops at the round limit', () => {
    const { factory, mainForkId, lastMessage } = setup();
    const run = factory.start(mainForkId, 'Add a button');
    const { leaseId } = factory.claim(run.id, 'runner-a')!;
    factory.report(run.id, leaseId, { type: 'start-scanned', scan: scan() });
    const finding = {
      id: 'f1',
      path: 'app/a.ts',
      startLine: 1,
      line: 2,
      severity: 'major' as const,
      body: 'The button has no label',
      suggestion: '',
    };
    const requestChanges = {
      type: 'reviewed' as const,
      report: {
        verdict: 'changes_requested' as const,
        summary: '',
        previous: [],
        findings: [finding],
      },
    };
    for (let round = 0; round < 5; round += 1) {
      factory.report(run.id, leaseId, builtEvent);
      factory.report(run.id, leaseId, requestChanges);
    }

    expect(factory.latestRun(mainForkId)).toMatchObject({
      state: 'stopped',
      stopReason: 'round_limit',
    });
    expect(lastMessage().text).toContain('The button has no label');
  });
});

describe('the end message', () => {
  // A run ended Done, or Stopped by the fork, with no other run of the fork active, and what its
  // message says after the workspace's state.
  const ends: [string, (context: ReturnType<typeof setup>) => FactoryRun, string][] = [
    ['done', (context) => doneRun(context), 'To land a repository as a pull request'],
    [
      'stopped',
      ({ factory, mainForkId }) => {
        factory.start(mainForkId, 'Add a button');
        return factory.requestStop(mainForkId, 'Wrong task');
      },
      'Nothing it built has passed the review.',
    ],
  ];

  it.each(ends)(
    'tells the fork its workspace is writable again once the %s run leaves none active',
    (_, end, rest) => {
      const run = end(setup());

      expect(endMessage(run, false)).toContain(`The workspace is writable again. ${rest}`);
    },
  );

  it.each(ends)(
    'leaves out that the workspace is writable while another run of the fork is active (%s)',
    (_, end, rest) => {
      const run = end(setup());

      const message = endMessage(run, true);

      expect(message).toContain(rest);
      expect(message).not.toContain('writable');
    },
  );
});

describe('stopping a factory run', () => {
  it("stops the fork's active run from the page, and refuses one that has ended", async () => {
    const { factory, mainForkId, request } = setup();
    const ended = factory.start(mainForkId, 'Add a button');
    factory.requestStop(mainForkId, 'Wrong task');
    const active = factory.start(mainForkId, 'Add a button again');

    const stopped = await request(`/api/factory-runs/${active.id}/stop`, { method: 'POST' });
    const refused = await request(`/api/factory-runs/${ended.id}/stop`, { method: 'POST' });

    expect(await stopped.json()).toMatchObject({ id: active.id, state: 'stopped' });
    expect(factory.latestRun(mainForkId)).toMatchObject({
      id: active.id,
      stopReason: 'cancelled',
      progress: { stopDetail: 'Stopped from the page.' },
    });
    expect(refused.status).toBe(400);
  });

  it('ends a run no runner holds at once', () => {
    const { factory, mainForkId } = setup();
    factory.start(mainForkId, 'Add a button');

    factory.requestStop(mainForkId, 'Wrong task');

    expect(factory.latestRun(mainForkId)).toMatchObject({
      state: 'stopped',
      stopReason: 'cancelled',
      progress: { stopDetail: 'Wrong task' },
    });
  });

  it('tells the holding runner through its heartbeat, and leaves the run to it', () => {
    const { factory, mainForkId } = setup();
    const run = factory.start(mainForkId, 'Add a button');
    const { leaseId } = factory.claim(run.id, 'runner-a')!;

    factory.requestStop(mainForkId, 'Wrong task');

    expect(factory.heartbeat(run.id, leaseId)).toEqual({ stop: 'Wrong task' });
    expect(factory.activeRun(mainForkId)).toMatchObject({ state: 'building' });
  });
});

describe('a runner restart during a factory run', () => {
  it('lets another runner claim the run once the lease runs out, in the state it reached', () => {
    const { factory, mainForkId, clock } = setup();
    const run = factory.start(mainForkId, 'Add a button');
    const first = factory.claim(run.id, 'runner-a')!;
    factory.report(run.id, first.leaseId, { type: 'start-scanned', scan: scan() });
    factory.report(run.id, first.leaseId, builtEvent);

    const whileHeld = factory.claim(run.id, 'runner-b');
    clock.now += factoryLeaseMs + 1;
    const after = factory.claim(run.id, 'runner-b');

    expect(whileHeld).toBeNull();
    expect(after).toMatchObject({ run: { state: 'reviewing', round: 1 } });
    expect(() => factory.heartbeat(run.id, first.leaseId)).toThrow(/no longer holds/);
  });
});

describe('the review gate', () => {
  it('refuses at once when the newest run did not end Done', async () => {
    const { factory, mainForkId } = setup();
    factory.start(mainForkId, 'Add a button');
    factory.requestStop(mainForkId, 'no');

    const verdict = await factory.requestGate(mainForkId, 7, 'app');

    expect(verdict).toMatchObject({
      posted: false,
      reason: expect.stringMatching(/didn't end Done/),
    });
  });

  it("hands the runner the Done state and returns the runner's verdict", async () => {
    const context = setup();
    doneRun(context);

    const asked = context.factory.requestGate(context.mainForkId, 7, 'app');
    const claimed = await context.runner('gates/claim', { waitMs: 0 });
    const settled = await context.runner(`gates/${claimed.body.gate.id}/verdict`, {
      verdict: { posted: true, sha: sha('b'), repository: 'owner/app' },
    });

    expect(claimed.body.gate).toMatchObject({ pullRequest: 7, repoPath: 'app', doneScan: scan() });
    expect(settled.status).toBe(200);
    expect(await asked).toEqual({ posted: true, sha: sha('b'), repository: 'owner/app' });
  });

  it('refuses when the runner gives no verdict in time', async () => {
    const context = setup();
    doneRun(context);

    const verdict = await context.factory.requestGate(context.mainForkId, 7, 'app', { waitMs: 5 });

    expect(verdict).toMatchObject({ posted: false });
  });
});

describe('factory runner routes', () => {
  it('claims a run the fork starts while the runner waits', async () => {
    const { runner, factory, mainForkId } = setup();

    const claim = runner('factory/claim', { runnerId: 'runner-a', waitMs: 5_000 });
    factory.start(mainForkId, 'Add a button');

    expect((await claim).body.lease).toMatchObject({
      run: { forkId: mainForkId, state: 'building' },
    });
  });

  it('refuses a report that is not a phase result', async () => {
    const { runner, factory, mainForkId } = setup();
    const run = factory.start(mainForkId, 'Add a button');
    const { leaseId } = factory.claim(run.id, 'runner-a')!;

    const response = await runner(`factory/${run.id}/report`, {
      leaseId,
      event: { type: 'built', report: { summary: 'x' }, scan: scan() },
    });

    expect(response.status).toBe(400);
  });

  it("marks the fork's workspace read-only and adds the status line while a run is active", async () => {
    const { runner, factory, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Use the factory');
    factory.start(mainForkId, 'Add a button');
    const lease = (await runner('claim', { runnerId: 'runner-a' })).body.lease;

    const context = await runner(`forks/${mainForkId}/context`, {
      leaseId: lease.leaseId,
      resume: false,
    });
    const input = await runner(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });

    expect(context.body.workspaceReadOnly).toBe(true);
    expect(input.body).toMatchObject({
      workspaceReadOnly: true,
      others: expect.stringMatching(/^Factory: Building/m),
    });
  });
});
