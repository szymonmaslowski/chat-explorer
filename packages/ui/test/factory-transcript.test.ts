import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptEntry } from '@shared/factory';
import FactoryTranscript from '../src/components/FactoryTranscript.vue';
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

const mountTranscript = async () => {
  const view = mount(FactoryTranscript, {
    props: {
      phaseId: 'phase_1',
      running: true,
      truncated: false,
      backfilled: false,
      connected: true,
    },
  });
  await flushPromises();
  return view;
};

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

    expect(view.findAll('.step-toggle').map((button) => button.text())).toEqual([
      '· Reading toolbar.ts',
      '· Running pnpm test',
      '· Running pnpm build',
    ]);
  });

  it('reads on when its phase ends, so it shows every step once reopened', async () => {
    const view = await mountTranscript();
    daemon.push(step(2, 'Running pnpm test'));

    await view.setProps({ running: false });
    await flushPromises();

    expect(view.get('.summary').text()).toContain('Transcript · 2 steps');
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

    expect(view.get('li.resumed').text()).toBe('Resumed after: exited with code 0');
  });
});
