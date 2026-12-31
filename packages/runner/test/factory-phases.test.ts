import { describe, expect, it } from 'vitest';
import {
  emptyFactoryProgress,
  type FactoryRun,
  type OpenFinding,
} from '@chat-explorer/shared/factory.js';
import type { ScannedRepo, ScanResult } from '../scan/workspace-scan.mjs';
import { outsideDiffFile, reviewerMessage } from '../src/factory/phase-messages.js';
import {
  parseBuilderReport,
  parseReviewerReport,
  PhaseOutputError,
} from '../src/factory/phase-output.js';

const sha = (digit: string) => digit.repeat(40);

describe("reading a phase's final reply", () => {
  it('reads a Builder report, bare or in a fenced block', () => {
    const report = {
      summary: 'Added the button',
      checks: 'unit: 12 passed',
      answers: [{ findingId: 'f1', status: 'fixed', note: 'In app.ts' }],
    };

    expect(parseBuilderReport(JSON.stringify(report))).toEqual(report);
    expect(parseBuilderReport('```json\n' + JSON.stringify(report) + '\n```')).toEqual(report);
  });

  it.each([
    ['prose', 'I added the button.'],
    ['a list', '[]'],
    [
      'an unknown answer status',
      '{"summary": "x", "answers": [{"findingId": "f1", "status": "done"}]}',
    ],
    ['no summary', '{"checks": "x"}'],
  ])('refuses a Builder reply that is %s', (_case, reply) => {
    expect(() => parseBuilderReport(reply)).toThrow(PhaseOutputError);
  });

  it('reads a review with its findings and the verdicts on earlier ones', () => {
    const review = {
      verdict: 'changes_requested',
      summary: 'One problem',
      previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
      findings: [
        {
          id: 'f2',
          path: 'app/a.ts',
          startLine: 3,
          line: 5,
          severity: 'nit',
          body: 'Rename it',
          suggestion: 'count',
        },
      ],
    };

    expect(parseReviewerReport(JSON.stringify(review))).toEqual(review);
  });

  it('refuses a review whose new finding takes the id of one still open', () => {
    const reply = JSON.stringify({
      verdict: 'changes_requested',
      summary: 's',
      previous: [{ findingId: 'f1', status: 'open', note: '' }],
      findings: [{ id: 'f1', path: 'a', body: 'Another point', severity: 'nit' }],
    });

    expect(() => parseReviewerReport(reply, ['f1'])).toThrow(PhaseOutputError);
    expect(parseReviewerReport(reply, []).findings).toHaveLength(1);
  });

  it.each([
    ['an unknown severity', [{ id: 'f1', path: 'a', body: 'b', severity: 'minor' }]],
    [
      'two findings with one id',
      [
        { id: 'f1', path: 'a', body: 'b', severity: 'nit' },
        { id: 'f1', path: 'c', body: 'd', severity: 'nit' },
      ],
    ],
  ])('refuses a review with %s', (_case, findings) => {
    const reply = JSON.stringify({ verdict: 'approved', summary: 's', previous: [], findings });

    expect(() => parseReviewerReport(reply)).toThrow(PhaseOutputError);
  });
});

const scanResult = (
  outside: ScanResult['outside']['changes'] = [],
  repo: Partial<ScannedRepo> = {},
): ScanResult => ({
  snapshot: sha('a'),
  phaseDiff: null,
  repos: [
    {
      path: 'app',
      head: sha('c'),
      base: sha('b'),
      diffFrom: sha('b'),
      roundFrom: null,
      branch: 'main',
      clean: true,
      uncommitted: null,
      remotes: [],
      changes: [
        {
          path: 'app/src/main.ts',
          ranges: [
            [45, 55],
            [89, 100],
          ],
          nameOnly: false,
          untracked: false,
        },
        { path: 'app/pnpm-lock.yaml', ranges: [], nameOnly: true, untracked: false },
      ],
      moreChanges: 0,
      ...repo,
    },
  ],
  removed: [{ path: 'old', head: sha('d') }],
  outside: { changes: outside, moreChanges: 0, diff: '' },
});

const run = (round: number, findings: OpenFinding[] = []): FactoryRun => ({
  id: 'factory_1',
  forkId: 'fork_1',
  explorationId: 'chat_1',
  task: 'Add a *button* to the toolbar.',
  state: 'reviewing',
  round,
  stopReason: null,
  progress: {
    ...emptyFactoryProgress,
    builderReport: { summary: 'Did it', checks: 'unit: 3 passed', answers: [] },
    reviewedScan:
      round > 1
        ? {
            snapshot: sha('a'),
            repos: [
              {
                path: 'app',
                head: sha('e'),
                base: sha('b'),
                clean: true,
                uncommitted: null,
                remotes: [],
              },
            ],
            removed: [],
            takenAt: 0,
          }
        : null,
    findings,
  },
  createdAt: 0,
  updatedAt: 0,
  endedAt: null,
});

describe("the Reviewer's message", () => {
  it('carries the task verbatim, the index with line ranges, and lockfiles by name only', () => {
    const message = reviewerMessage({ run: run(1), workspace: '/w', scan: scanResult() });

    expect(message).toContain('Add a *button* to the toolbar.');
    expect(message).toContain('app/src/main.ts:45-55, 89-100');
    expect(message).toMatch(/app\/pnpm-lock\.yaml(?!:)/);
    expect(message).toContain(sha('d').slice(0, 12));
  });

  it("gives each repository the whole run's range and, from round 2, the round's own", () => {
    const first = reviewerMessage({ run: run(1), workspace: '/w', scan: scanResult() });
    const second = reviewerMessage({ run: run(2), workspace: '/w', scan: scanResult() });

    expect(first).toContain(`git diff ${sha('b')}`);
    expect(first).not.toContain(`git diff ${sha('e')} HEAD`);
    expect(second).toContain(`git diff ${sha('e')} HEAD`);
  });

  it("starts the whole run's and the round's diffs where the scan says their histories meet", () => {
    const scan = scanResult([], { diffFrom: sha('f'), roundFrom: sha('9') });

    const message = reviewerMessage({ run: run(2), workspace: '/w', scan });

    expect(message).toContain(`Whole run: \`git diff ${sha('f')}\``);
    expect(message).toContain(`This round: \`git diff ${sha('9')} HEAD\``);
  });

  it("tells how to list the commits of the start and the reviewed head that HEAD's history left out", () => {
    const scan = scanResult([], { diffFrom: sha('f'), roundFrom: sha('9') });

    const message = reviewerMessage({ run: run(2), workspace: '/w', scan });

    expect(message).toContain(`\`git log ${sha('f')}..${sha('b')}\``);
    expect(message).toContain(`\`git log ${sha('9')}..${sha('e')}\``);
  });

  it("adds nothing to the whole run's range when HEAD's history has the start", () => {
    const message = reviewerMessage({ run: run(1), workspace: '/w', scan: scanResult() });

    expect(message).toContain('plus uncommitted and untracked files). This round');
  });

  // A run that started with the repository on `branch`.
  const startedOn = (branch: string | null): FactoryRun => {
    const started = run(1);
    const repo = { path: 'app', head: sha('b'), base: sha('b'), branch, clean: true };
    const startScan = { snapshot: sha('a'), repos: [{ ...repo, uncommitted: null, remotes: [] }] };
    return {
      ...started,
      progress: { ...started.progress, startScan: { ...startScan, removed: [], takenAt: 0 } },
    };
  };

  it.each([
    ['another branch', 'docs-a', 'feature-b', 'branch: `docs-a` → `feature-b`'],
    [
      'a detached HEAD',
      'docs-a',
      null,
      `branch: \`docs-a\` → detached at ${sha('c').slice(0, 12)}`,
    ],
    ['the same branch', 'feature-b', 'feature-b', 'branch `feature-b`, HEAD'],
  ])('names the branch, and the one at the start when it is on %s now', (_, before, now, line) => {
    const message = reviewerMessage({
      run: startedOn(before),
      workspace: '/w',
      scan: scanResult([], { branch: now }),
    });

    expect(message).toContain(line);
  });

  it('points at the diff file only when files outside any repository changed', () => {
    const outside = [
      {
        path: 'notes.md',
        ranges: [[1, 2]] as [number, number][],
        nameOnly: false,
        untracked: false,
      },
    ];

    expect(reviewerMessage({ run: run(1), workspace: '/w', scan: scanResult() })).not.toContain(
      outsideDiffFile,
    );
    expect(reviewerMessage({ run: run(1), workspace: '/w', scan: scanResult(outside) })).toContain(
      outsideDiffFile,
    );
  });

  it("adds the open findings with the Builder's answers once there are any", () => {
    const finding: OpenFinding = {
      id: 'f1',
      path: 'app/a.ts',
      startLine: 1,
      line: 2,
      severity: 'major',
      body: 'No label',
      suggestion: '',
      answer: { findingId: 'f1', status: 'declined', note: 'Icons only' },
    };

    const message = reviewerMessage({
      run: run(2, [finding]),
      workspace: '/w',
      scan: scanResult(),
    });

    expect(message).toContain('"note": "Icons only"');
  });
});
