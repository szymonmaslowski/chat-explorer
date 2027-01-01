import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyFactoryProgress, factoryRunSummary, type FactoryRun } from '@shared/factory';
import FactoryRunList from '../src/components/FactoryRunList.vue';
import { formatDateTime } from '../src/lib/date-time';
import { emitFactoryEvent } from '../src/stores/factory-events';

const minute = 60_000;

const run = (id: string, task: string, createdAt: number, overrides: Partial<FactoryRun> = {}) =>
  factoryRunSummary({
    id,
    forkId: 'fork_1',
    explorationId: 'chat_1',
    task,
    state: 'done',
    round: 1,
    stopReason: null,
    progress: emptyFactoryProgress,
    createdAt,
    updatedAt: createdAt,
    endedAt: createdAt + 2 * minute,
    ...overrides,
  });

const older = run('factory_1', 'Add a save button', 1 * minute);
const newer = run('factory_2', 'Add a cancel button', 5 * minute);

// The daemon answers with the fork's runs newest first.
vi.mock('../src/api', () => ({
  api: { factoryRuns: async () => [newer, older] },
}));

// The list keeps the reader at the newest; the test's document has no scrolling to do it with.
HTMLElement.prototype.scrollTo = () => {};

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function opened() {
  const view = mount(FactoryRunList, { props: { forkId: 'fork_1', connected: true } });
  mounted.push(view);
  await flushPromises();
  return view;
}

const labels = (view: ReturnType<typeof mount>) =>
  view.findAll('button.run').map((box) => box.attributes('aria-label'));

describe("a fork's list of factory runs", () => {
  it('lists the runs oldest first, as the chat reads', async () => {
    const view = await opened();

    expect(labels(view)).toEqual([
      `Run started ${formatDateTime(older.createdAt)}, took 2m 0s, Done, 1 review round`,
      `Run started ${formatDateTime(newer.createdAt)}, took 2m 0s, Done, 1 review round`,
    ]);
  });

  it('puts a run that started live at the end', async () => {
    const view = await opened();
    const started = run('factory_3', 'Add a reset button', 9 * minute, {
      state: 'building',
      round: 0,
      endedAt: null,
    });

    emitFactoryEvent({ type: 'factory-run.updated', run: started });
    await flushPromises();

    expect(labels(view).at(-1)).toMatch(
      new RegExp(`^Run started ${formatDateTime(started.createdAt)}, running for .*, Building$`),
    );
  });

  it("shows a run's start and length, then its state, and not its task", async () => {
    const box = (await opened()).findAll('button.run')[0]!;

    expect(box.findAll(':scope > span').map((line) => line.text())).toEqual([
      `${formatDateTime(older.createdAt)} · took 2m 0s`,
      'Done · 1 review round',
    ]);
  });
});
