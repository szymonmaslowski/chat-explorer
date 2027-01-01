import { describe, expect, it } from 'vitest';
import type { FactoryRun } from '@chat-explorer/shared/factory.js';
import type { ForkRun } from '@chat-explorer/shared/types.js';
import { factoryRunDetail, withFactoryRun } from '../src/store/building-status.js';
import { createTestStore, seedConversation } from './helpers.js';

describe("a fork's status while its factory run is active", () => {
  it.each([
    ['building', 0, 'Builder'],
    ['reviewing', 2, 'Reviewer, round 2'],
    ['fixing', 1, 'Builder, round 1'],
  ] as const)('tells a run %s in round %i as "%s"', (state, round, detail) => {
    expect(factoryRunDetail({ state, round })).toBe(detail);
  });

  const run = (status: ForkRun['status'], statusDetail: string | null = null) =>
    ({ forkId: 'fork_1', status, statusDetail }) as ForkRun;
  const reviewing = { state: 'reviewing', round: 2, endedAt: null } as FactoryRun;

  it.each([
    ['an idle agent', run('idle'), run('building', 'Reviewer, round 2')],
    [
      'an agent the owner wrote to, which keeps working',
      run('working'),
      run('working', 'Reviewer, round 2'),
    ],
    [
      'an agent that failed, which keeps its reason',
      run('failed', 'It broke.'),
      run('failed', 'It broke.'),
    ],
    [
      'an agent waiting for the usage limit, which keeps its time',
      run('waiting_limit', '5pm'),
      run('waiting_limit', '5pm'),
    ],
  ])('shows %s', (_, shown, expected) => {
    expect(withFactoryRun(shown, reviewing)).toEqual(expected);
  });

  it('is building from the moment the run starts, live and in a snapshot, until it ends', () => {
    const { store, runs, events } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setForkCoding(mainForkId, true);
    store.submit(explorationId, mainForkId, 'Start the factory');
    store.deliverQueued(explorationId);
    const question = store.readFork(mainForkId).messages.at(-1)!;
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.answer(mainForkId, lease.leaseId, 'Started it.');
    runs.finishTurn(mainForkId, lease.leaseId, question.id);
    runs.release(mainForkId, lease.leaseId);
    const shown = () => store.snapshot(explorationId).forkRuns[0];
    const published = () =>
      events.filter((event) => event.type === 'fork-run.updated').at(-1) as {
        run: ForkRun;
      };

    const factoryRun = runs.factory.start(mainForkId, 'Add a button');
    const whileActive = [shown(), published().run];
    runs.factory.stopRun(factoryRun.id, 'Stopped from the page.');

    expect(whileActive).toMatchObject([
      { status: 'building', statusDetail: 'Builder' },
      { status: 'building', statusDetail: 'Builder' },
    ]);
    expect([shown(), published().run]).toMatchObject([
      { status: 'idle', statusDetail: null },
      { status: 'idle', statusDetail: null },
    ]);
  });
});
