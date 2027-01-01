import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import type { FactoryPhase } from '@shared/factory';
import FactoryPhaseDetails from '../src/components/FactoryPhaseDetails.vue';

vi.mock('../src/api', () => ({
  api: { factoryTranscript: async () => ({ entries: [], nextAfter: null }) },
}));

const phase: FactoryPhase = {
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
  endedAt: 10,
  outcome: 'answered',
  failure: null,
  exit: null,
  hostSlept: true,
  resumedAfter: 'the computer slept during the phase',
  afterScan: null,
  transcriptTruncated: false,
  stepCount: 0,
  backfilled: false,
  report: { summary: 'Built it', checks: 'ok', answers: [] },
};

it('says a phase was resumed once, and why its container stopped', () => {
  const view = mount(FactoryPhaseDetails, {
    props: { phase, resolvedIn: new Map(), connected: true },
  });

  expect(view.get('.badge').text()).toBe('Resumed once after: the computer slept during the phase');
});
