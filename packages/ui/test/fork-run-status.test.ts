import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForkRun } from '@shared/types';
import ForkRunStatus from '../src/components/ForkRunStatus.vue';
import { waitsForOfflineRunner } from '../src/lib/read-state';

const handForkToTerminal = vi.fn(async (_forkId: string) => ({ ok: true }));
vi.mock('../src/api', () => ({
  api: { handForkToTerminal: (forkId: string) => handForkToTerminal(forkId) },
}));

const forkRun = (changes: Partial<ForkRun> = {}): ForkRun => ({
  forkId: 'fork_side',
  explorationId: 'chat_x',
  status: 'idle',
  statusDetail: null,
  attempt: 1,
  heldByTerminal: false,
  handledUpTo: null,
  model: null,
  contextTokens: null,
  contextWindow: null,
  tooLongBrief: null,
  workspaceSize: null,
  backgroundTasks: [],
  updatedAt: 0,
  ...changes,
});

const waiting = (props: { coding?: boolean; terminalAttached?: boolean } = {}) =>
  mount(ForkRunStatus, {
    props: {
      forkId: 'fork_side',
      run: null,
      awaitingAnswer: true,
      waitsForRunner: true,
      coding: false,
      terminalAttached: true,
      ...props,
    },
  });

describe('a fork waiting for an offline runner', () => {
  beforeEach(() => handForkToTerminal.mockClear());

  it('says so, and hands the fork to the terminal on request', async () => {
    const status = waiting();
    expect(status.text()).toContain('The runner is offline, so this fork waits for it.');
    await status.get('button').trigger('click');
    await flushPromises();
    expect(handForkToTerminal).toHaveBeenCalledWith('fork_side');
    expect(status.text()).toContain('Handed to the terminal');
    expect(status.find('button').exists()).toBe(false);
  });

  it('offers the hand-over again once the session it went to is gone', async () => {
    const status = waiting();
    await status.get('button').trigger('click');
    await flushPromises();
    expect(status.text()).toContain('Handed to the terminal');
    await status.setProps({ terminalAttached: false });
    expect(status.text()).toContain('The runner is offline, so this fork waits for it.');
  });

  it('offers no hand-over without a terminal session attached', () => {
    const button = waiting({ terminalAttached: false }).get('button');
    expect(button.attributes('disabled')).toBeDefined();
    expect(button.attributes('title')).toBe('No terminal session is attached to this chat.');
  });

  it('offers no hand-over for a coding fork, which needs the runner', () => {
    const status = waiting({ coding: true });
    expect(status.text()).toContain('this coding fork needs it');
    expect(status.find('button').exists()).toBe(false);
  });

  it('offers the hand-over for the fork a runner died on, not Stop', () => {
    const status = mount(ForkRunStatus, {
      props: {
        forkId: 'fork_side',
        run: forkRun({ status: 'working', heldByTerminal: false }),
        awaitingAnswer: true,
        waitsForRunner: true,
        coding: false,
        terminalAttached: true,
      },
    });
    expect(status.text()).toContain('The runner is offline, so this fork waits for it.');
    expect(status.get('button').text()).toBe('Answer in the terminal');
  });

  it('shows the usual answering line while the runner is around', () => {
    const status = mount(ForkRunStatus, {
      props: { forkId: 'fork_side', run: null, awaitingAnswer: true },
    });
    expect(status.text()).toBe('Claude is answering…');
  });
});

describe('which forks wait for an offline runner', () => {
  const side = { parentForkId: 'fork_main' } as Parameters<typeof waitsForOfflineRunner>[0]['fork'];
  const waits = (run: ForkRun | null, fork = side) =>
    waitsForOfflineRunner({ fork, run, awaitingAnswer: true, runnerOffline: true });

  it('counts a fork never run, an idle one, and one a dead runner was working on', () => {
    expect(waits(null)).toBe(true);
    expect(waits(forkRun())).toBe(true);
    expect(waits(forkRun({ status: 'working' }))).toBe(true);
  });

  it('leaves out the main fork, a failed run and a fork the terminal holds', () => {
    expect(waits(null, { ...side, parentForkId: null })).toBe(false);
    expect(waits(forkRun({ status: 'failed' }))).toBe(false);
    expect(waits(forkRun({ status: 'working', heldByTerminal: true }))).toBe(false);
  });
});
