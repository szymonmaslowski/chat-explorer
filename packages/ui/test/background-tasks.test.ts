import { describe, expect, it } from 'vitest';
import {
  backgroundTaskWarnAfterMs,
  backgroundTasksShown,
  chatHasOverdueTask,
} from '../src/lib/background-tasks';

const now = 100_000_000;
const task = (id: string, minutesAgo: number, command = `task ${id}`) => ({
  id,
  command,
  startedAt: now - minutesAgo * 60_000,
});

describe("what the page says of a fork's background tasks", () => {
  it('says what runs and for how long, with no warning under the limit', () => {
    expect(backgroundTasksShown([task('b1', 12, 'pnpm test --watch')], now, null)).toEqual({
      label: 'Background task running: pnpm test --watch for 12 min',
      tasks: [{ id: 'b1', command: 'pnpm test --watch', ranFor: 'for 12 min' }],
      warning: null,
    });
  });

  it('warns once a task has run past the limit', () => {
    const shown = backgroundTasksShown([task('b1', 20, 'pnpm test --watch')], now, null);

    expect(shown?.warning).toBe('A background task has run for 20 min: pnpm test --watch');
  });

  it('counts several tasks, and warns of those past the limit', () => {
    const shown = backgroundTasksShown([task('b1', 30), task('b2', 16), task('b3', 1)], now, null);

    expect([shown?.label, shown?.warning]).toEqual([
      '3 background tasks',
      '2 background tasks have run for over 15 min',
    ]);
  });

  it.each([
    ['exactly at the limit', [task('b1', backgroundTaskWarnAfterMs / 60_000)], null],
    ['while snoozed', [task('b1', 20)], now + 1],
  ])('gives no warning %s', (_case, tasks, snoozedUntil) => {
    expect(backgroundTasksShown(tasks, now, snoozedUntil)?.warning).toBeNull();
  });

  it('warns again once the snooze is over', () => {
    expect(backgroundTasksShown([task('b1', 20)], now, now)?.warning).not.toBeNull();
  });

  it('says nothing while no task runs', () => {
    expect(backgroundTasksShown([], now, null)).toBeNull();
  });
});

describe("the chats list's mark of a task that runs long", () => {
  it('marks a chat with a task past the limit in a fork not snoozed', () => {
    const tasks = [
      { ...task('b1', 20), forkId: 'fork_a' },
      { ...task('b2', 20), forkId: 'fork_b' },
    ];

    expect([
      chatHasOverdueTask(tasks, now, () => null),
      chatHasOverdueTask(tasks, now, (forkId) => (forkId === 'fork_a' ? now + 1 : null)),
      chatHasOverdueTask(tasks, now, () => now + 1),
    ]).toEqual([true, true, false]);
  });
});
