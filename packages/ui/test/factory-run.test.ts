import { describe, expect, it } from 'vitest';
import {
  emptyFactoryProgress,
  type FactoryPhase,
  type FactoryRunDetail,
  type TranscriptEntry,
} from '@shared/factory';
import {
  factorySections,
  formatDuration,
  mergePhases,
  pullRequestUrl,
  resolvedRounds,
  runFailed,
  transcriptSteps,
} from '../src/lib/factory-run';

const phase = (
  id: string,
  role: FactoryPhase['role'],
  state: FactoryPhase['state'],
  round: number,
  startedAt: number,
  endedAt: number | null,
  report: FactoryPhase['report'] = null,
): FactoryPhase =>
  ({
    id,
    runId: 'factory_1',
    role,
    state,
    round,
    model: 'opus',
    effort: null,
    message: '',
    inputScan: { repos: [], outside: { changes: [], moreChanges: 0 }, takenAt: startedAt },
    startedAt,
    endedAt,
    outcome: endedAt === null ? null : 'answered',
    failure: null,
    exit: null,
    hostSlept: false,
    resumedAfter: null,
    afterScan: null,
    transcriptTruncated: false,
    backfilled: false,
    report,
  }) as FactoryPhase;

const detail = (
  phases: FactoryPhase[],
  run: Partial<FactoryRunDetail['run']> = {},
): FactoryRunDetail => ({
  run: {
    id: 'factory_1',
    forkId: 'fork_1',
    explorationId: 'chat_1',
    task: 'Add a button',
    state: 'building',
    round: 0,
    stopReason: null,
    progress: emptyFactoryProgress,
    createdAt: 0,
    updatedAt: 0,
    endedAt: null,
    ...run,
  },
  phases,
  phaseHistory: true,
  gates: [],
});

const review = (previous: { findingId: string; status: 'resolved' | 'open' }[]) => ({
  verdict: 'changes_requested' as const,
  summary: '',
  previous: previous.map((item) => ({ ...item, note: '' })),
  findings: [],
});

describe("a factory run's sections", () => {
  it('follows the states in order, with their times, and closes with the end', () => {
    const sections = factorySections(
      detail(
        [
          phase('p1', 'builder', 'building', 0, 10, 20),
          phase('p2', 'reviewer', 'reviewing', 1, 30, 40),
          phase('p3', 'builder', 'fixing', 1, 50, 60),
          phase('p4', 'reviewer', 'reviewing', 2, 70, 80),
        ],
        { state: 'done', endedAt: 90 },
      ),
    );

    expect(sections.map(({ title, startedAt, endedAt }) => [title, startedAt, endedAt])).toEqual([
      ['Building', 10, 20],
      ['Reviewing round 1', 30, 40],
      ['Fixing round 1', 50, 60],
      ['Reviewing round 2', 70, 80],
      ['Done', 90, 90],
    ]);
  });

  it("keeps a phase run again after a runner's restart in its state's section, open while it runs", () => {
    const sections = factorySections(
      detail([
        phase('p1', 'builder', 'building', 0, 10, 15),
        phase('p2', 'builder', 'building', 0, 20, null),
      ]),
    );

    expect(sections).toMatchObject([
      { title: 'Building', startedAt: 10, endedAt: null, phases: [{ id: 'p1' }, { id: 'p2' }] },
    ]);
  });
});

describe("merging a run's read with the phases that came live", () => {
  const running = phase('p1', 'builder', 'building', 0, 10, null);
  const done = phase('p1', 'builder', 'building', 0, 10, 20);
  const resumed = { ...running, resumedAfter: 'The container stopped.' };
  const truncated = { ...running, transcriptTruncated: true };

  it.each([
    ['a live copy that predates its end', [done], [running], [done]],
    ['a read that predates its end', [running], [done], [done]],
    [
      'copies that each saw one of its marks',
      [resumed],
      [truncated],
      [{ ...resumed, transcriptTruncated: true }],
    ],
  ])('keeps all a phase has done, from %s', (_, read, live, merged) => {
    expect(mergePhases(read, live)).toEqual(merged);
  });

  it('adds a phase only a live event brought, in the order the phases started', () => {
    const reviewing = phase('p2', 'reviewer', 'reviewing', 1, 30, null);

    expect(mergePhases([done], [reviewing])).toEqual([done, reviewing]);
  });
});

describe('resolved findings', () => {
  it('are marked with the round of the review that resolved them, first resolution counting', () => {
    const rounds = resolvedRounds([
      phase('p2', 'reviewer', 'reviewing', 1, 0, 1, review([])),
      phase(
        'p4',
        'reviewer',
        'reviewing',
        2,
        2,
        3,
        review([
          { findingId: 'f1', status: 'resolved' },
          { findingId: 'f2', status: 'open' },
        ]),
      ),
      phase(
        'p6',
        'reviewer',
        'reviewing',
        3,
        4,
        5,
        review([
          { findingId: 'f1', status: 'resolved' },
          { findingId: 'f2', status: 'resolved' },
        ]),
      ),
    ]);

    expect([...rounds]).toEqual([
      ['f1', 2],
      ['f2', 3],
    ]);
  });
});

describe("a phase's transcript steps", () => {
  const entry = (
    id: number,
    kind: TranscriptEntry['kind'],
    text: string,
    stepId: string | null = null,
  ): TranscriptEntry => ({
    id,
    phaseId: 'p1',
    runId: 'factory_1',
    kind,
    toolName: kind === 'tool' ? 'Bash' : null,
    stepId,
    text,
    truncated: false,
    backfilled: false,
    createdAt: id,
  });

  it('puts each result under its step, even when calls run side by side', () => {
    const steps = transcriptSteps([
      entry(1, 'text', 'Looking.'),
      entry(2, 'tool', 'Running pnpm test', 'a'),
      entry(3, 'tool', 'Reading a.ts', 'b'),
      entry(4, 'tool-result', 'contents of a.ts', 'b'),
      entry(5, 'tool-result', '3 passed', 'a'),
    ]);

    expect(
      steps.map((step) =>
        step.kind === 'step' ? [step.summary, step.result?.text ?? null] : [step.kind, step.text],
      ),
    ).toEqual([
      ['text', 'Looking.'],
      ['Running pnpm test', '3 passed'],
      ['Reading a.ts', 'contents of a.ts'],
    ]);
  });

  it('marks where the phase went on after its container stopped, between its steps', () => {
    const steps = transcriptSteps([
      entry(1, 'tool', 'Running pnpm test', 'a'),
      entry(2, 'resumed', 'Resumed after: the computer slept during the phase'),
      entry(3, 'tool', 'Running pnpm build', 'b'),
    ]);

    expect(
      steps.map((step) => (step.kind === 'step' ? step.summary : [step.kind, step.text])),
    ).toEqual([
      'Running pnpm test',
      ['resumed', 'Resumed after: the computer slept during the phase'],
      'Running pnpm build',
    ]);
  });

  it('shows a result with no step of its own as a step', () => {
    const steps = transcriptSteps([entry(1, 'tool-result', 'orphan', 'z')]);

    expect(steps).toMatchObject([{ kind: 'step', result: { text: 'orphan' } }]);
  });
});

describe('the runs list', () => {
  it.each([
    ['failed', true],
    ['round_limit', true],
    ['cancelled', false],
  ] as const)('marks a run stopped as %s as failed: %s', (stopReason, failed) => {
    expect(runFailed({ state: 'stopped', stopReason })).toBe(failed);
  });

  it.each([
    [45_000, '45s'],
    [192_000, '3m 12s'],
    [3_900_000, '1h 5m'],
  ])('gives a duration of %i ms as %s', (milliseconds, text) => {
    expect(formatDuration(milliseconds)).toBe(text);
  });
});

describe("a gate verdict's pull request", () => {
  it('links the pull request a posted verdict was about, and none for a refusal', () => {
    const posted = pullRequestUrl({
      pullRequest: 42,
      repoPath: 'app',
      verdict: { posted: true, sha: 'a'.repeat(40), repository: 'owner/app' },
      decidedAt: 0,
    });
    const refused = pullRequestUrl({
      pullRequest: 42,
      repoPath: 'app',
      verdict: { posted: false, reason: 'Not clean' },
      decidedAt: 0,
    });

    expect([posted, refused]).toEqual(['https://github.com/owner/app/pull/42', null]);
  });
});
