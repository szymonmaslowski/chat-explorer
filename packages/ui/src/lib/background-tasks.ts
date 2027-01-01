import type { BackgroundTask } from '@shared/types';

// After how long a background task gets a warning, how long Snooze hides it, and what Ask Claude
// puts in the reply box.
export const backgroundTaskWarnAfterMs = 15 * 60_000;
export const backgroundTaskSnoozeMs = 60 * 60_000;
export const askAboutBackgroundTask =
  'What is the background task doing, and does it still need to run?';
// The engine can't end one task alone, so Stop ends the fork's session, with its container.
export const stopBackgroundTaskNote = "Stops the fork's session";
// The chats list's mark for a chat with a task past the limit.
export const overdueTaskMark = 'Background task running long';

const ranFor = (ms: number) =>
  ms < 60_000 ? 'for less than a minute' : `for ${Math.floor(ms / 60_000)} min`;

// What the page says of a fork's background tasks: a line while any runs, each task with how long
// it has run, and a warning once one has run past the limit, unless the reader snoozed it. Null
// while none runs.
export function backgroundTasksShown(
  tasks: readonly BackgroundTask[],
  now: number,
  snoozedUntil: number | null,
) {
  if (tasks.length === 0) return null;
  const each = tasks.map((task) => ({
    id: task.id,
    command: task.command,
    ranFor: ranFor(Math.max(0, now - task.startedAt)),
  }));
  const label =
    tasks.length === 1
      ? `Background task running: ${each[0]!.command} ${each[0]!.ranFor}`
      : `${tasks.length} background tasks`;
  const overdue = tasks.filter((task) => now - task.startedAt > backgroundTaskWarnAfterMs);
  const snoozed = snoozedUntil !== null && now < snoozedUntil;
  const warning =
    overdue.length === 0 || snoozed
      ? null
      : overdue.length === 1
        ? `A background task has run ${ranFor(now - overdue[0]!.startedAt)}: ${overdue[0]!.command}`
        : `${overdue.length} background tasks have run for over ${backgroundTaskWarnAfterMs / 60_000} min`;
  return { label, tasks: each, warning };
}

// Whether a chat has a background task past the limit, in a fork the reader didn't snooze, for
// the mark on the chats list.
export function chatHasOverdueTask(
  tasks: readonly (BackgroundTask & { forkId: string })[],
  now: number,
  snoozedUntil: (forkId: string) => number | null,
) {
  return tasks.some(
    (task) => backgroundTasksShown([task], now, snoozedUntil(task.forkId))?.warning,
  );
}
