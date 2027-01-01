import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emptyFactoryProgress,
  factoryRunSummary,
  type FactoryPhase,
  type FactoryRunDetail,
} from '@shared/factory';
import FactoryRunView from '../src/components/FactoryRunView.vue';
import { emitFactoryEvent } from '../src/stores/factory-events';

// The run's reads, each answered when the test says, as a daemon that answers a read before a
// phase that comes live just after it.
const reads: ((detail: FactoryRunDetail) => void)[] = [];
vi.mock('../src/api', () => ({
  api: {
    factoryRun: () => new Promise<FactoryRunDetail>((resolve) => reads.push(resolve)),
    factoryTranscript: async () => ({ entries: [], nextAfter: null }),
  },
}));

const phase = (id: string, role: FactoryPhase['role'], startedAt: number): FactoryPhase =>
  ({
    id,
    runId: 'factory_1',
    role,
    state: role === 'builder' ? 'building' : 'reviewing',
    round: role === 'builder' ? 0 : 1,
    model: 'opus',
    effort: null,
    message: '',
    inputScan: { repos: [], outside: { changes: [], moreChanges: 0 }, takenAt: startedAt },
    startedAt,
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
  }) as FactoryPhase;

const detail = (phases: FactoryPhase[]): FactoryRunDetail => ({
  run: {
    id: 'factory_1',
    forkId: 'fork_1',
    explorationId: 'chat_1',
    task: 'Add a reset button',
    state: phases.length > 1 ? 'reviewing' : 'building',
    round: phases.length - 1,
    stopReason: null,
    progress: emptyFactoryProgress,
    createdAt: 0,
    updatedAt: 0,
    endedAt: null,
  },
  phases,
  phaseHistory: true,
  gates: [],
});

// The view keeps the reader at the newest; the test's document has no scrolling to do it with.
HTMLElement.prototype.scrollTo = () => {};

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const opened = () => {
  reads.length = 0;
  const view = mount(FactoryRunView, { props: { runId: 'factory_1', connected: true } });
  mounted.push(view);
  return view;
};

const headers = (view: ReturnType<typeof mount>) =>
  view.findAll('.state-header h3').map((header) => header.text());

const building = phase('phase_build', 'builder', 10);
const reviewing = phase('phase_review', 'reviewer', 20);

describe("a running run's view", () => {
  it('keeps a phase that came live while a read it predates was on its way', async () => {
    const view = opened();
    reads.shift()!(detail([building]));
    await flushPromises();
    // The Builder is done: the run's update starts a read, then the Reviewer starts, live.
    emitFactoryEvent({
      type: 'factory-run.updated',
      run: factoryRunSummary(detail([building]).run),
    });
    emitFactoryEvent({ type: 'factory-phase.updated', phase: reviewing });
    await flushPromises();

    reads.shift()!(detail([building]));
    await flushPromises();

    expect(headers(view)).toEqual(['Building', 'Reviewing round 1']);
  });

  it('keeps the newer of two reads that were answered out of order', async () => {
    const view = opened();
    reads.shift()!(detail([building]));
    await flushPromises();
    const update = { type: 'factory-run.updated', run: factoryRunSummary(detail([]).run) } as const;
    emitFactoryEvent(update);
    emitFactoryEvent(update);
    const [older, newer] = reads.splice(0);

    newer!(detail([building, reviewing]));
    await flushPromises();
    older!(detail([building]));
    await flushPromises();

    expect(headers(view)).toEqual(['Building', 'Reviewing round 1']);
  });

  it('keeps a phase that came live before its first read was answered', async () => {
    const view = opened();
    emitFactoryEvent({ type: 'factory-phase.updated', phase: reviewing });

    reads.shift()!(detail([building]));
    await flushPromises();

    expect(headers(view)).toEqual(['Building', 'Reviewing round 1']);
  });
});
