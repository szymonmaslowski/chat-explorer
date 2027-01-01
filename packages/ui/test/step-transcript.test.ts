import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Activity, ActivitySummary } from '@shared/types';
import StepTranscript from '../src/components/StepTranscript.vue';

const startedAt = Date.parse('2026-12-29T12:56:00Z');

const step = (text: string, createdAt: number): Activity => ({
  id: `activity_${createdAt}`,
  explorationId: 'chat_x',
  forkId: 'fork_x',
  afterMessageId: 'msg_x',
  attempt: 1,
  kind: 'tool',
  text,
  result: null,
  interrupted: false,
  createdAt,
});

const summaryOf = (activities: Activity[]): ActivitySummary => ({
  forkId: 'fork_x',
  afterMessageId: 'msg_x',
  attempt: 1,
  count: activities.length,
  interrupted: false,
  firstAt: activities[0]!.createdAt,
  lastAt: activities.at(-1)!.createdAt,
});

describe('an open turn', () => {
  beforeEach(() => vi.useFakeTimers({ now: startedAt }));
  afterEach(() => vi.useRealTimers());

  it('shows its newest step and how long ago it started, ticking', async () => {
    const activities = [
      step('Reading report.pdf', startedAt - 5_000),
      step('Running gh pr view 110', startedAt),
    ];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(activities), steps: activities, working: true },
    });
    expect(group.get('.current-text').text()).toBe('Running gh pr view 110');
    expect(group.get('.current-time').text()).toBe('· started 0s ago');

    await vi.advanceTimersByTimeAsync(9 * 60_000 + 12_000);
    expect(group.get('.current-time').text()).toBe('· started 9m 12s ago');
  });

  it('times the newest step even before its steps have loaded', () => {
    vi.setSystemTime(startedAt + 30_000);
    const activities = [step('Running gh pr view 110', startedAt)];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(activities), steps: [], working: true },
    });
    expect(group.get('.current-text').text()).toBe('Newest step');
    expect(group.get('.current-time').text()).toBe('· started 30s ago');
  });

  it('keeps the newest step and its time in view with the steps closed', async () => {
    const activities = [
      step('Reading report.pdf', startedAt - 5_000),
      step('Running gh pr view 110', startedAt),
    ];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(activities), steps: activities, working: true },
    });
    await group.get('.summary').trigger('click');
    expect(group.find('.steps').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(group.get('.current-text').text()).toBe('Running gh pr view 110');
    expect(group.get('.current-time').text()).toBe('· started 1m 5s ago');
  });

  it('stops timing once the fork has answered after the newest step', async () => {
    const activities = [step('Running gh pr view 110', startedAt)];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(activities), steps: activities, working: true },
    });
    expect(group.find('.current-time').exists()).toBe(true);
    await group.setProps({ answered: true });
    expect(group.find('.current-time').exists()).toBe(false);
    expect(group.get('.summary').text()).toContain('Working · 1 step');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times a step that arrives live by this device's clock", async () => {
    const first = [step('Reading report.pdf', startedAt)];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(first), steps: first, working: true },
    });
    // The daemon's clock runs 20 s ahead of this device's.
    const activities = [...first, step('Running gh pr view 110', startedAt + 20_000)];
    await group.setProps({
      summary: summaryOf(activities),
      steps: activities,
      newestArrivedAt: startedAt,
    });
    expect(group.get('.current-time').text()).toBe('· started 0s ago');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(group.get('.current-time').text()).toBe('· started 5s ago');
  });

  it("times a turn's first step that arrives live by this device's clock", async () => {
    // The daemon's clock runs 20 s behind this device's.
    const activities = [step('Running gh pr view 110', startedAt - 20_000)];
    const group = mount(StepTranscript, {
      props: {
        summary: summaryOf(activities),
        steps: activities,
        working: true,
        newestArrivedAt: startedAt,
      },
    });
    expect(group.get('.current-time').text()).toBe('· started 0s ago');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(group.get('.current-time').text()).toBe('· started 5s ago');
  });

  it('keeps the real age of a step the page learns late, as after the device slept', async () => {
    const first = [step('Reading report.pdf', startedAt - 300_000)];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(first), steps: first, working: true },
    });
    const activities = [...first, step('Running gh pr view 110', startedAt - 240_000)];
    await group.setProps({
      summary: summaryOf(activities),
      steps: activities,
      newestArrivedAt: startedAt,
    });
    expect(group.get('.current-time').text()).toBe('· started 4m 0s ago');
  });

  it('drops the line once the turn has ended', async () => {
    const activities = [step('Running gh pr view 110', startedAt)];
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(activities), steps: activities, working: true },
    });
    await group.setProps({ working: false });
    expect(group.find('.current-step').exists()).toBe(false);
  });
});

describe("a finished turn's steps", () => {
  const ran = step('Running pnpm test', startedAt);
  const opened = async (steps: Activity[]) => {
    const group = mount(StepTranscript, {
      props: { summary: summaryOf(steps), steps, working: false },
    });
    await group.get('.summary').trigger('click');
    return group;
  };

  it('open a tool call to the result that came back for it, its left-out middle set apart', async () => {
    const group = await opened([
      { ...ran, result: 'Tests start\n\n[… 500 characters left out …]\n\nTests 12 passed' },
    ]);

    await group.get('.step-toggle').trigger('click');

    expect(group.get('.result').text()).toBe(
      'Tests start[… 500 characters left out …]Tests 12 passed',
    );
    expect(group.get('.result .left-out').text()).toBe('[… 500 characters left out …]');
  });

  it('open a step with a result by a click on it, with no arrow, saying whether it is open', async () => {
    const group = await opened([{ ...ran, result: 'Tests 12 passed' }]);
    const toggle = group.get('.step-toggle');
    expect(toggle.text()).toBe('Running pnpm test');
    expect(toggle.attributes('aria-expanded')).toBe('false');

    await toggle.trigger('click');
    const openState = [toggle.attributes('aria-expanded'), group.find('.result').exists()];
    await toggle.trigger('click');

    expect(openState).toEqual(['true', true]);
    expect([toggle.attributes('aria-expanded'), group.find('.result').exists()]).toEqual([
      'false',
      false,
    ]);
  });

  it('show a step whose result never came as a line with nothing to open', async () => {
    const group = await opened([ran]);

    expect(group.get('.steps li').text()).toBe('Running pnpm test');
    expect(group.find('.steps button').exists()).toBe(false);
  });
});
