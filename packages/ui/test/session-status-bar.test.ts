import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import SessionStatusBar from '../src/components/SessionStatusBar.vue';

const bar = (run: { status: 'building' | 'working'; factoryDetail: string | null }) =>
  mount(SessionStatusBar, {
    props: {
      status: 'listening',
      connected: true,
      explorationId: 'chat_1',
      run: { ...run, awaitingAnswer: false },
    },
  });

describe("a fork's status while its factory run is active", () => {
  it('says building, with the phase and round, in a class of its own', () => {
    const status = bar({ status: 'building', factoryDetail: 'Reviewer, round 2' });

    expect(status.get('.label').text()).toBe('building · Reviewer, round 2');
    expect(status.classes()).toContain('building');
  });

  it("says working for an agent the owner wrote to, with the factory's phase beside it", () => {
    const status = bar({ status: 'working', factoryDetail: 'Builder' });

    expect(status.get('.label').text()).toBe('working · Builder');
    expect(status.attributes('title')).toBe(
      'Claude is answering in this fork; its factory run: Builder',
    );
  });
});
