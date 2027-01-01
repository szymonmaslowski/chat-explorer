import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryPhase, TranscriptEntry } from '@shared/factory';
import FactoryPhaseDetails from '../src/components/FactoryPhaseDetails.vue';
import { emitFactoryEvent } from '../src/stores/factory-events';

// The daemon's transcript of the phase, which the view reads a page at a time.
const daemon: TranscriptEntry[] = [];
vi.mock('../src/api', () => ({
  api: {
    factoryTranscript: async (_phaseId: string, after: number) => ({
      entries: daemon.filter((entry) => entry.id > after),
      nextAfter: null,
    }),
  },
}));

const step = (id: number, text: string): TranscriptEntry => ({
  id,
  phaseId: 'phase_1',
  runId: 'factory_1',
  kind: 'tool',
  toolName: 'Bash',
  stepId: `s${id}`,
  text,
  truncated: false,
  backfilled: false,
  createdAt: id,
});

const running = {
  id: 'phase_1',
  runId: 'factory_1',
  role: 'builder',
  state: 'building',
  round: 0,
  model: 'opus',
  effort: null,
  message: '# Task',
  inputScan: { repos: [], outside: { changes: [], moreChanges: 0 }, takenAt: 0 },
  startedAt: 0,
  endedAt: null,
  outcome: null,
  failure: null,
  exit: null,
  hostSlept: false,
  resumedAfter: null,
  afterScan: null,
  transcriptTruncated: false,
  stepCount: 0,
  backfilled: false,
  report: null,
} as FactoryPhase;

// The phase's transcript, with the rest of its details around it.
const mountTranscript = async () => {
  const view = mount(FactoryPhaseDetails, {
    props: { phase: running, resolvedIn: new Map(), connected: true },
  });
  await flushPromises();
  return view;
};

const stepTexts = (view: Awaited<ReturnType<typeof mountTranscript>>) =>
  view.findAll('.steps li .step-text').map((step) => step.text());

beforeEach(() => {
  daemon.splice(0, daemon.length, step(1, 'Reading toolbar.ts'));
});

describe("a running phase's transcript", () => {
  it('reads on, when the connection comes back, the steps that came while it was down', async () => {
    const view = await mountTranscript();
    await view.setProps({ connected: false });
    daemon.push(step(2, 'Running pnpm test'), step(3, 'Running pnpm build'));
    // Only the newest arrives live once the stream is back, before the page reads on.
    emitFactoryEvent({
      type: 'factory-transcript.added',
      phaseId: 'phase_1',
      runId: 'factory_1',
      entries: [daemon[2]!],
    });

    await view.setProps({ connected: true });
    await flushPromises();

    expect(stepTexts(view)).toEqual([
      'Reading toolbar.ts',
      'Running pnpm test',
      'Running pnpm build',
    ]);
  });

  it('reads on when its phase ends, so it shows every step once reopened', async () => {
    const view = await mountTranscript();
    daemon.push(step(2, 'Running pnpm test'));

    await view.setProps({ phase: { ...running, endedAt: 10, outcome: 'answered' } });
    await flushPromises();

    expect(view.get('.step-transcript > .summary').text()).toMatch(/^▸ Worked · 2 steps$/);
  });

  it('shows the line where the phase went on after its container stopped', async () => {
    daemon.push({
      ...step(2, ''),
      kind: 'resumed',
      toolName: null,
      stepId: null,
      text: 'Resumed after: exited with code 0',
    });

    const view = await mountTranscript();

    expect(view.get('li.resumed .step-text').text()).toBe('Resumed after: exited with code 0');
  });
});

describe("a phase's transcript, read as a conversation turn's steps", () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  beforeEach(() => vi.useFakeTimers({ now, toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('says Working with the newest step timed while the phase runs, and Worked for its length after', async () => {
    daemon.splice(0, daemon.length, { ...step(1, 'Reading toolbar.ts'), createdAt: now - 5_000 });
    const view = mount(FactoryPhaseDetails, {
      props: {
        phase: { ...running, startedAt: now - 20_000 },
        resolvedIn: new Map(),
        connected: true,
      },
    });
    await flushPromises();
    const summary = () => view.get('.step-transcript > .summary').text();

    expect(summary()).toMatch(/^▾ Working · 1 step$/);
    expect(view.get('.steps li .current-time').text()).toBe('· started 5s ago');

    await view.setProps({
      phase: { ...running, startedAt: now - 20_000, endedAt: now + 2_000, outcome: 'answered' },
    });
    await flushPromises();

    expect(summary()).toMatch(/^▸ Worked for 22s · 1 step$/);
  });
});
