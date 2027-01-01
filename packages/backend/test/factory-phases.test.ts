import { describe, expect, it } from 'vitest';
import {
  transcriptEntryHeadLength,
  transcriptEntryTailLength,
  transcriptMaxEntries,
  type PhaseScan,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import { createTestApp, seedConversation } from './helpers.js';

const sha = (digit: string) => digit.repeat(40);

const workspaceScan: WorkspaceScan = {
  snapshot: sha('a'),
  repos: [
    {
      path: 'app',
      head: sha('b'),
      base: sha('b'),
      branch: 'main',
      clean: true,
      uncommitted: null,
      remotes: [],
    },
  ],
  removed: [],
  takenAt: 1,
};

const phaseScan: PhaseScan = {
  repos: [
    {
      path: 'app',
      branch: 'main',
      head: sha('b'),
      base: sha('b'),
      diffFrom: sha('b'),
      roundFrom: null,
      clean: true,
      changes: [{ path: 'app/a.ts', ranges: [[1, 2]], nameOnly: false, untracked: false }],
      moreChanges: 0,
    },
  ],
  outside: { changes: [], moreChanges: 0 },
  takenAt: 2,
};

const builderReport = { summary: 'Built it', checks: 'unit: 4 passed', answers: [] };

function setup() {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  context.store.setForkCoding(conversation.mainForkId, true);
  const factory = context.runs.factory;
  // A run claimed by a runner and past its start scan, ready for its first Builder phase.
  const claimedRun = () => {
    const run = factory.start(conversation.mainForkId, 'Add a button\n\nIn the toolbar.');
    const { leaseId } = factory.claim(run.id, 'runner-a')!;
    factory.report(run.id, leaseId, { type: 'start-scanned', scan: workspaceScan });
    return { run, leaseId };
  };
  const startBuilder = (runId: string, leaseId: string) =>
    factory.startPhase(runId, leaseId, {
      role: 'builder',
      model: 'opus',
      effort: null,
      message: '# Task\n\nAdd a button',
      inputScan: phaseScan,
    });
  return { ...context, ...conversation, factory, claimedRun, startBuilder };
}

describe('factory phase records', () => {
  it('keeps what the phase was sent and what it answered, with its start and end times', () => {
    const { factory, clock, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    clock.now = 5_000;
    const phase = startBuilder(run.id, leaseId);
    clock.now = 9_000;

    factory.endPhase(run.id, leaseId, phase.id, {
      outcome: 'answered',
      failure: null,
      exit: null,
      hostSlept: false,
      report: builderReport,
      afterScan: phaseScan,
    });

    expect(factory.runDetail(run.id)).toMatchObject({
      phaseHistory: true,
      phases: [
        {
          role: 'builder',
          state: 'building',
          round: 0,
          model: 'opus',
          effort: null,
          message: '# Task\n\nAdd a button',
          inputScan: phaseScan,
          startedAt: 5_000,
          endedAt: 9_000,
          outcome: 'answered',
          report: builderReport,
          afterScan: phaseScan,
        },
      ],
    });
  });

  it.each([
    ['cancelled', 'cancelled', 'Wrong task'],
    ['failed', 'failed', "The Builder's reply wasn't the JSON asked for, twice."],
  ] as const)(
    'ends a phase still open as %s when the run stops that way',
    (reason, outcome, detail) => {
      const { factory, mainForkId, claimedRun, startBuilder } = setup();
      const { run, leaseId } = claimedRun();
      startBuilder(run.id, leaseId);

      factory.report(run.id, leaseId, { type: 'stop', reason, detail });

      expect(factory.runDetail(run.id).phases).toMatchObject([
        { outcome, failure: detail, endedAt: expect.any(Number) },
      ]);
      expect(factory.runsOf(mainForkId)).toMatchObject([
        { state: 'stopped', stopReason: reason, stopDetail: detail, active: false },
      ]);
    },
  );

  it('ends a phase the previous runner left open as interrupted when the next one runs it again', () => {
    const { factory, clock, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    startBuilder(run.id, leaseId);
    clock.now += 61_000;
    const { leaseId: nextLease } = factory.claim(run.id, 'runner-b')!;

    startBuilder(run.id, nextLease);

    expect(factory.runDetail(run.id).phases).toMatchObject([
      { outcome: 'interrupted', endedAt: expect.any(Number) },
      { outcome: null, endedAt: null },
    ]);
  });

  it('refuses a phase the run is not in, and a report of the wrong role', () => {
    const { factory, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    const review = { verdict: 'approved' as const, summary: 'Fine', previous: [], findings: [] };

    expect(() =>
      factory.startPhase(run.id, leaseId, {
        role: 'reviewer',
        model: 'opus',
        effort: null,
        message: 'Review',
        inputScan: phaseScan,
      }),
    ).toThrow(/reviewer doesn't run while the run is building/);
    expect(() =>
      factory.endPhase(run.id, leaseId, phase.id, {
        outcome: 'answered',
        failure: null,
        exit: null,
        hostSlept: false,
        report: review,
        afterScan: null,
      }),
    ).toThrow(/isn't a builder's report/);
  });

  it('marks a run from before phases were recorded as having no phase history', () => {
    const { factory, database, claimedRun } = setup();
    const { run } = claimedRun();
    database.run('UPDATE factory_runs SET phase_history = 0 WHERE id = ?', run.id);

    expect(factory.runDetail(run.id)).toMatchObject({
      phaseHistory: false,
      phases: [],
      run: { id: run.id, progress: { startScan: workspaceScan } },
    });
  });
});

describe('a phase transcript', () => {
  it('cuts a long entry to its first and last part, with what was left out, and reads in pages', () => {
    const { factory, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    factory.addTranscript(run.id, leaseId, phase.id, [
      {
        kind: 'text',
        toolName: null,
        stepId: null,
        text: 'Looking at the toolbar.',
        truncated: false,
      },
      {
        kind: 'tool',
        toolName: 'Read',
        stepId: 'toolu_1',
        text: 'Reading toolbar.ts',
        truncated: false,
      },
      {
        kind: 'tool-result',
        toolName: null,
        stepId: 'toolu_1',
        text: `${'a'.repeat(2_000)}${'b'.repeat(2_000)}${'c'.repeat(3_000)}`,
        truncated: false,
      },
    ]);

    const first = factory.transcript(phase.id, 0, 2);
    const second = factory.transcript(phase.id, first.nextAfter!, 2);

    expect(
      first.entries.map((entry) => [entry.kind, entry.toolName, entry.stepId, entry.text]),
    ).toEqual([
      ['text', null, null, 'Looking at the toolbar.'],
      ['tool', 'Read', 'toolu_1', 'Reading toolbar.ts'],
    ]);
    expect(second).toMatchObject({
      entries: [{ kind: 'tool-result', stepId: 'toolu_1', truncated: true }],
      nextAfter: null,
    });
    expect(second.entries[0]!.text).toBe(
      `${'a'.repeat(transcriptEntryHeadLength)}\n\n[… 2904 characters left out …]\n\n${'b'.repeat(72)}${'c'.repeat(transcriptEntryTailLength - 72)}`,
    );
  });

  it('counts its steps on the phase, each call with its result as one', () => {
    const { factory, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    const entry = (kind: 'text' | 'tool' | 'tool-result', stepId: string | null = null) => ({
      kind,
      toolName: kind === 'tool' ? 'Bash' : null,
      stepId,
      text: 'some text',
      truncated: false,
    });

    factory.addTranscript(run.id, leaseId, phase.id, [
      entry('text'),
      entry('tool', 'toolu_1'),
      entry('tool-result', 'toolu_1'),
      entry('tool', 'toolu_2'),
    ]);

    expect(factory.runDetail(run.id).phases[0]).toMatchObject({ stepCount: 3 });
  });

  it('drops entries past the phase cap and marks the phase truncated', () => {
    const { factory, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    const entry = {
      kind: 'text' as const,
      toolName: null,
      stepId: null,
      text: 'step',
      truncated: false,
    };

    const { added } = factory.addTranscript(
      run.id,
      leaseId,
      phase.id,
      Array.from({ length: transcriptMaxEntries + 5 }, () => entry),
    );

    expect(added).toBe(transcriptMaxEntries);
    expect(factory.runDetail(run.id).phases[0]).toMatchObject({ transcriptTruncated: true });
  });
});

describe("the page's factory reads", () => {
  it("lists a fork's runs and reads one with its phases and a page of a transcript", async () => {
    const { request, mainForkId, factory, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    factory.addTranscript(run.id, leaseId, phase.id, [
      { kind: 'text', toolName: null, stepId: null, text: 'On it.', truncated: false },
    ]);

    const runs = await (await request(`/api/forks/${mainForkId}/factory-runs`)).json();
    const detail = await (await request(`/api/factory-runs/${run.id}`)).json();
    const transcript = await (await request(`/api/factory-phases/${phase.id}/transcript`)).json();

    expect(runs).toEqual([
      {
        id: run.id,
        forkId: mainForkId,
        title: 'Add a button',
        state: 'building',
        stopReason: null,
        stopDetail: null,
        round: 0,
        active: true,
        createdAt: run.createdAt,
        endedAt: null,
      },
    ]);
    expect(detail).toMatchObject({ run: { id: run.id }, phases: [{ id: phase.id }] });
    expect(transcript).toMatchObject({ entries: [{ text: 'On it.' }], nextAfter: null });
  });
});

describe("a chat's active factory runs", () => {
  it('lists the runs still going in forks of the chat, leaving out ended runs and other chats', async () => {
    const { request, store, explorationId, mainForkId, factory } = setup();
    factory.start(mainForkId, 'Add a button');
    factory.requestStop(mainForkId, 'Not now.');
    const active = factory.start(mainForkId, 'Add a menu');
    const otherChat = seedConversation(store);
    store.setForkCoding(otherChat.mainForkId, true);
    factory.start(otherChat.mainForkId, 'Elsewhere');

    const response = await request(`/api/explorations/${explorationId}/factory-runs/active`);

    expect(await response.json()).toEqual([
      expect.objectContaining({
        id: active.id,
        forkId: mainForkId,
        state: 'building',
        active: true,
      }),
    ]);
  });

  it('refuses a chat that does not exist', () => {
    const { factory } = setup();

    expect(() => factory.activeRunsOf('chat_missing')).toThrow(/does not exist/);
  });
});

describe('factory events', () => {
  it('tells the page of a run moving, a phase starting and ending, and its transcript growing', () => {
    const { factory, events, claimedRun, startBuilder } = setup();
    const { run, leaseId } = claimedRun();
    const phase = startBuilder(run.id, leaseId);
    factory.addTranscript(run.id, leaseId, phase.id, [
      { kind: 'text', toolName: null, stepId: null, text: 'On it.', truncated: false },
    ]);
    factory.endPhase(run.id, leaseId, phase.id, {
      outcome: 'answered',
      failure: null,
      exit: null,
      hostSlept: false,
      report: builderReport,
      afterScan: phaseScan,
    });

    const factoryEvents = events
      .filter((event) => event.type.startsWith('factory-'))
      .map((event) =>
        event.type === 'factory-run.updated'
          ? [event.type, event.run.state]
          : event.type === 'factory-phase.updated'
            ? [event.type, event.phase.outcome]
            : event.type === 'factory-transcript.added'
              ? [event.type, event.entries.map((entry) => entry.text)]
              : [event.type],
      );
    expect(factoryEvents).toEqual([
      ['factory-run.updated', 'building'],
      ['factory-run.updated', 'building'],
      ['factory-phase.updated', null],
      ['factory-transcript.added', ['On it.']],
      ['factory-phase.updated', 'answered'],
    ]);
  });
});

describe('the gate verdict', () => {
  it('is kept on the run with its pull request and repository', async () => {
    const { factory, mainForkId, claimedRun } = setup();
    const { run, leaseId } = claimedRun();
    factory.report(run.id, leaseId, { type: 'built', report: builderReport, scan: workspaceScan });
    factory.report(run.id, leaseId, {
      type: 'reviewed',
      report: { verdict: 'approved', summary: 'Fine', previous: [], findings: [] },
    });
    factory.report(run.id, leaseId, { type: 'done-scanned', scan: workspaceScan });
    const asked = factory.requestGate(mainForkId, 42, 'app');
    const gate = factory.claimGate()!;

    factory.settleGate(gate.id, { posted: true, sha: sha('b'), repository: 'owner/app' });
    await asked;

    expect(factory.runDetail(run.id).gates).toEqual([
      {
        pullRequest: 42,
        repoPath: 'app',
        verdict: { posted: true, sha: sha('b'), repository: 'owner/app' },
        decidedAt: expect.any(Number),
      },
    ]);
  });
});
