import { describe, expect, it } from 'vitest';
import {
  emptyFactoryProgress,
  factoryRoundLimit,
  factoryStatusLine,
  FactoryTransitionError,
  nextFactoryStep,
  type BuilderReport,
  type Finding,
  type FactoryStep,
  type ReviewerReport,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';

const scan = (head: string): WorkspaceScan => ({
  snapshot: `snapshot-${head}`,
  repos: [{ path: 'app', head, base: 'start', clean: true, uncommitted: null, remotes: [] }],
  removed: [],
  takenAt: 1,
});

const built = (answers: BuilderReport['answers'] = []) => ({
  type: 'built' as const,
  report: { summary: 'Did it', checks: 'tests: 3 passed', answers },
  scan: scan(`head-${answers.length}`),
});

const finding = (id: string): Finding => ({
  id,
  path: 'app/src/main.ts',
  startLine: 1,
  line: 2,
  severity: 'nit',
  body: 'Rename it',
  suggestion: 'better',
});

const review = (report: Partial<ReviewerReport>) => ({
  type: 'reviewed' as const,
  report: {
    verdict: 'changes_requested' as const,
    summary: 'Looked',
    previous: [],
    findings: [],
    ...report,
  },
});

const building: FactoryStep = {
  state: 'building',
  round: 0,
  stopReason: null,
  progress: { ...emptyFactoryProgress, startScan: scan('start') },
};

const reviewingWithFinding = () =>
  nextFactoryStep(
    nextFactoryStep(nextFactoryStep(building, built()), review({ findings: [finding('f1')] })),
    built([{ findingId: 'f1', status: 'fixed', note: 'Renamed' }]),
  );

describe('a factory run', () => {
  it('goes from building to reviewing round 1 with the scan and the report', () => {
    const step = nextFactoryStep(building, built());

    expect(step).toMatchObject({
      state: 'reviewing',
      round: 1,
      progress: { startScan: scan('start'), builtScan: scan('head-0'), approved: false },
    });
  });

  it('goes to fixing when the review leaves findings open', () => {
    const step = nextFactoryStep(
      nextFactoryStep(building, built()),
      review({ findings: [finding('f1')] }),
    );

    expect(step).toMatchObject({
      state: 'fixing',
      round: 1,
      progress: { findings: [{ id: 'f1', answer: null }] },
    });
  });

  it("gives the open findings the Builder's answers for the next review", () => {
    expect(reviewingWithFinding()).toMatchObject({
      state: 'reviewing',
      round: 2,
      progress: { findings: [{ id: 'f1', answer: { status: 'fixed', note: 'Renamed' } }] },
    });
  });

  it('counts an approval that leaves a new finding open as changes requested', () => {
    const step = nextFactoryStep(
      nextFactoryStep(building, built()),
      review({ verdict: 'approved', findings: [finding('n1')] }),
    );

    expect(step).toMatchObject({ state: 'fixing', progress: { approved: false } });
  });

  it.each([
    ['marked open', [{ findingId: 'f1', status: 'open' as const, note: 'Not yet' }]],
    ['not mentioned', []],
  ])('counts an approval with an earlier finding %s as changes requested', (_case, previous) => {
    const step = nextFactoryStep(reviewingWithFinding(), review({ verdict: 'approved', previous }));

    expect(step).toMatchObject({ state: 'fixing', progress: { findings: [{ id: 'f1' }] } });
  });

  it('waits in reviewing for the Done scan after an approving review, then is done with it', () => {
    const approved = nextFactoryStep(
      reviewingWithFinding(),
      review({
        verdict: 'approved',
        previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
      }),
    );
    const done = nextFactoryStep(approved, { type: 'done-scanned', scan: scan('head-1') });

    expect(approved).toMatchObject({
      state: 'reviewing',
      progress: { approved: true, findings: [] },
    });
    expect(done).toMatchObject({ state: 'done', round: 2, progress: { doneScan: scan('head-1') } });
  });

  it('stops failed, with no Done state, when a head moved after the approving review', () => {
    const approved = nextFactoryStep(
      reviewingWithFinding(),
      review({
        verdict: 'approved',
        previous: [{ findingId: 'f1', status: 'resolved', note: '' }],
      }),
    );

    const step = nextFactoryStep(approved, { type: 'done-scanned', scan: scan('unreviewed') });

    expect(step).toMatchObject({
      state: 'stopped',
      stopReason: 'failed',
      progress: { doneScan: null, stopDetail: expect.stringMatching(/app moved to unreviewed/) },
    });
  });

  it('stops failed when a repository dirty in both scans has other uncommitted changes', () => {
    const dirty = (fingerprint: string): WorkspaceScan => ({
      ...scan('same'),
      repos: [
        {
          path: 'app',
          head: 'same',
          base: 'start',
          clean: false,
          uncommitted: fingerprint,
          remotes: [],
        },
      ],
    });
    const approved = nextFactoryStep(
      nextFactoryStep(building, { ...built(), scan: dirty('a'.repeat(64)) }),
      review({ verdict: 'approved' }),
    );

    const step = nextFactoryStep(approved, { type: 'done-scanned', scan: dirty('b'.repeat(64)) });

    expect(step).toMatchObject({
      state: 'stopped',
      stopReason: 'failed',
      progress: {
        doneScan: null,
        stopDetail: expect.stringMatching(/uncommitted changes changed/),
      },
    });
  });

  it('refuses the Done scan without an approving review', () => {
    expect(() =>
      nextFactoryStep(nextFactoryStep(building, built()), {
        type: 'done-scanned',
        scan: scan('x'),
      }),
    ).toThrow(FactoryTransitionError);
  });

  it('stops at the round limit when the last review still requests changes', () => {
    let step = nextFactoryStep(building, built());
    for (let round = 1; round < factoryRoundLimit; round += 1) {
      step = nextFactoryStep(nextFactoryStep(step, review({ findings: [finding('f1')] })), built());
    }

    const last = nextFactoryStep(step, review({ findings: [finding('f1')] }));

    expect(last).toMatchObject({
      state: 'stopped',
      round: factoryRoundLimit,
      stopReason: 'round_limit',
    });
  });

  it.each(['building', 'reviewing', 'fixing'] as const)('stops from %s when cancelled', (state) => {
    const step = nextFactoryStep(
      { ...building, state, round: 1 },
      { type: 'stop', reason: 'cancelled', detail: 'Not needed' },
    );

    expect(step).toMatchObject({
      state: 'stopped',
      stopReason: 'cancelled',
      progress: { stopDetail: 'Not needed' },
    });
  });

  it.each([
    ['a Builder report while reviewing', { ...building, state: 'reviewing' as const }, built()],
    ['a review while building', building, review({})],
    ['anything once stopped', { ...building, state: 'stopped' as const }, built()],
    ['anything once done', { ...building, state: 'done' as const }, review({})],
  ])('refuses %s', (_case, step, event) => {
    expect(() => nextFactoryStep(step, event)).toThrow(FactoryTransitionError);
  });
});

describe('the start scan of a factory run', () => {
  it('is taken once, before the Builder reports', () => {
    const fresh = { ...building, progress: emptyFactoryProgress };

    const scanned = nextFactoryStep(fresh, { type: 'start-scanned', scan: scan('start') });

    expect(() => nextFactoryStep(fresh, built())).toThrow(FactoryTransitionError);
    expect(scanned).toMatchObject({ state: 'building', progress: { startScan: scan('start') } });
    expect(() => nextFactoryStep(scanned, { type: 'start-scanned', scan: scan('again') })).toThrow(
      FactoryTransitionError,
    );
  });
});

describe('the factory status line', () => {
  it('carries the round once a review has started, and none while building', () => {
    expect(factoryStatusLine({ state: 'fixing', round: 3 })).toMatch(
      new RegExp(`round 3 of ${factoryRoundLimit}`),
    );
    expect(factoryStatusLine({ state: 'building', round: 0 })).not.toMatch(/round/);
  });

  it.each(['done', 'stopped'] as const)('is left out once the run is %s', (state) => {
    expect(factoryStatusLine({ state, round: 2 })).toBeNull();
  });
});
