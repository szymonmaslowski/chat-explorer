import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ForkRunStatus from '../src/components/ForkRunStatus.vue';

const handForkToTerminal = vi.fn(async (_forkId: string) => ({ ok: true }));
vi.mock('../src/api', () => ({
  api: { handForkToTerminal: (forkId: string) => handForkToTerminal(forkId) },
}));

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

  it('shows the usual answering line while the runner is around', () => {
    const status = mount(ForkRunStatus, {
      props: { forkId: 'fork_side', run: null, awaitingAnswer: true },
    });
    expect(status.text()).toBe('Claude is answering…');
  });
});
