import type { APIRequestContext } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';

const sha = (digit: string) => digit.repeat(40);

const workspaceScan = (head: string) => ({
  snapshot: sha('a'),
  repos: [
    {
      path: 'app',
      head,
      base: sha('1'),
      branch: 'main',
      clean: true,
      uncommitted: null,
      remotes: [],
    },
  ],
  removed: [],
  takenAt: Date.now(),
});

const phaseScan = (head: string) => ({
  repos: [
    {
      path: 'app',
      branch: 'feature-save',
      head,
      base: sha('1'),
      diffFrom: sha('1'),
      roundFrom: null,
      clean: true,
      changes: [{ path: 'app/save.ts', ranges: [[1, 20]], nameOnly: false, untracked: false }],
      moreChanges: 0,
    },
  ],
  outside: { changes: [], moreChanges: 0 },
  takenAt: Date.now(),
});

export const builderReply = (summary: string, answers: object[] = []) => ({
  summary,
  checks: 'unit: 12 passed',
  answers,
});

export const finding = {
  id: 'f1',
  path: 'app/save.ts',
  startLine: 3,
  line: 5,
  severity: 'major',
  body: 'The button has no label.',
  suggestion: 'Add aria-label="Save".',
};

// A long command output, cut to its start and end as the runner stores it.
export const longOutput = `${'a'.repeat(1_024)}\n\n[… 5000 characters left out …]\n\n${'Tests 12 passed'.padStart(3_072, 'z')}`;

// A coding fork whose factory runs the test drives as the runner would: each run is started by the
// fork's own tool in a turn, then claimed, and its scans, phases and steps are reported.
export async function factoryFork(request: APIRequestContext) {
  const { explorationId, mainForkId: forkId } = await newChat(request, 'Build the app');
  await request.patch(`/api/forks/${forkId}/coding`, { data: { coding: true } });
  const runner = fakeRunner(request);

  async function startRun(task: string) {
    const { lease } = await runner.call('claim', {
      runnerId: 'e2e-runner',
      explorationId,
      waitMs: 5_000,
    });
    await runner.call(`forks/${forkId}/input`, { leaseId: lease.leaseId });
    await runner.call(`forks/${forkId}/turn/start`, { leaseId: lease.leaseId });
    await runner.tool(lease.toolsToken, 'start_factory', { task });
    await answerAndEndTurn(request, runner, {
      explorationId,
      forkId,
      leaseId: lease.leaseId,
      content: 'I started the factory.',
    });
    await runner.call(`forks/${forkId}/release`, { leaseId: lease.leaseId });
    const { lease: factoryLease } = await runner.call('factory/claim', {
      runnerId: 'e2e-runner',
      waitMs: 5_000,
    });
    const runId: string = factoryLease.run.id;
    const leaseId: string = factoryLease.leaseId;
    const report = (event: object) => runner.call(`factory/${runId}/report`, { leaseId, event });
    await report({ type: 'start-scanned', scan: workspaceScan(sha('1')) });

    const startPhase = async (role: 'builder' | 'reviewer', message: string, head: string) =>
      (
        await runner.call(`factory/${runId}/phases`, {
          leaseId,
          role,
          model: 'opus',
          effort: null,
          message,
          inputScan: phaseScan(head),
        })
      ).id as string;
    const transcript = (phaseId: string, entries: object[]) =>
      runner.call(`factory/${runId}/phases/${phaseId}/transcript`, { leaseId, entries });
    const endPhase = (phaseId: string, end: object) =>
      runner.call(`factory/${runId}/phases/${phaseId}/end`, {
        leaseId,
        failure: null,
        exit: null,
        hostSlept: false,
        report: null,
        afterScan: null,
        ...end,
      });
    const built = (summary: string, head: string, answers: object[] = []) =>
      report({ type: 'built', report: builderReply(summary, answers), scan: workspaceScan(head) });
    const reviewed = (reviewReport: object) => report({ type: 'reviewed', report: reviewReport });
    return {
      runId,
      report,
      startPhase,
      transcript,
      endPhase,
      built,
      reviewed,
      workspaceScan,
      phaseScan,
    };
  }

  return { explorationId, forkId, startRun };
}

export type FactoryRunDriver = Awaited<
  ReturnType<Awaited<ReturnType<typeof factoryFork>>['startRun']>
>;

const step = (stepId: string, summary: string, result: string) => [
  { kind: 'tool', toolName: 'Bash', stepId, text: summary, truncated: false },
  { kind: 'tool-result', toolName: null, stepId, text: result, truncated: result.length > 4_000 },
];

// A run driven to Done: a build, a review with a finding, a fix, and an approving review.
export async function doneRun(driver: FactoryRunDriver) {
  const build = await driver.startPhase(
    'builder',
    '# Task\n\nAdd a **save** button to the toolbar.\n\nThe workspace is /workspace.',
    sha('1'),
  );
  await driver.transcript(build, [
    {
      kind: 'text',
      toolName: null,
      stepId: null,
      text: 'Looking at the toolbar.',
      truncated: false,
    },
    ...step('s1', 'Running pnpm test', longOutput),
  ]);
  await driver.endPhase(build, {
    outcome: 'answered',
    report: builderReply('Built the save button'),
    afterScan: driver.phaseScan(sha('2')),
  });
  await driver.built('Built the save button', sha('2'));
  const review = await driver.startPhase(
    'reviewer',
    '# Review, round 1 of 5\n\nReview the save button.',
    sha('2'),
  );
  const changes = {
    verdict: 'changes_requested',
    summary: 'One finding',
    previous: [],
    findings: [finding],
  };
  await driver.endPhase(review, { outcome: 'answered', report: changes });
  await driver.reviewed(changes);
  const fix = await driver.startPhase(
    'builder',
    '# Review round 1 of 5: changes requested\n\nFix f1.',
    sha('2'),
  );
  const answers = [{ findingId: 'f1', status: 'fixed', note: 'Added the label' }];
  await driver.endPhase(fix, {
    outcome: 'answered',
    report: builderReply('Labelled the button', answers),
    afterScan: driver.phaseScan(sha('3')),
  });
  await driver.built('Labelled the button', sha('3'), answers);
  const second = await driver.startPhase(
    'reviewer',
    '# Review, round 2 of 5\n\nCheck the fix.',
    sha('3'),
  );
  const approval = {
    verdict: 'approved',
    summary: 'Ready',
    previous: [{ findingId: 'f1', status: 'resolved', note: 'Labelled' }],
    findings: [],
  };
  await driver.endPhase(second, { outcome: 'answered', report: approval });
  await driver.reviewed(approval);
  await driver.report({ type: 'done-scanned', scan: driver.workspaceScan(sha('3')) });
}

// A run whose Builder's container stopped without answering, so the run stopped failed.
export async function failedRun(driver: FactoryRunDriver) {
  const failure = "The Builder's container stopped before it answered: exited with code 1: boom.";
  const build = await driver.startPhase('builder', '# Task\n\nAdd a cancel button.', sha('3'));
  await driver.endPhase(build, {
    outcome: 'failed',
    failure,
    exit: { code: 1, stderrTail: 'boom' },
  });
  await driver.report({ type: 'stop', reason: 'failed', detail: failure });
}

// A run whose Builder is working now, with one step so far.
export async function runningRun(driver: FactoryRunDriver) {
  const build = await driver.startPhase('builder', '# Task\n\nAdd a reset button.', sha('3'));
  await driver.transcript(build, step('r1', 'Reading toolbar.ts', 'export const toolbar = [];'));
  return build;
}
