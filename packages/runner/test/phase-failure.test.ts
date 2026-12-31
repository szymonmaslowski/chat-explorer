import { describe, expect, it } from 'vitest';
import { containerExitOf, exitReason } from '../src/factory/phase-failure.js';
import { SleepWatch } from '../src/factory/sleep-watch.js';

describe("a phase container's exit", () => {
  it('is worded as its exit code with the last lines of its standard error', () => {
    const stderr = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');

    const exit = containerExitOf(1, `${stderr}\n`);

    expect(exit.stderrTail.split('\n')).toEqual(
      Array.from({ length: 10 }, (_, index) => `line ${index + 3}`),
    );
    expect(exitReason(exit)).toBe(`exited with code 1: ${exit.stderrTail}`);
  });

  it.each([
    [0, 'exited with code 0'],
    [null, 'stopped with no exit code'],
  ])('is worded by its code alone when it wrote nothing (%s)', (code, reason) => {
    expect(exitReason(containerExitOf(code, ''))).toBe(reason);
  });
});

describe('the sleep watch', () => {
  it('tells a sleep from a late timer by how far the clock jumped between ticks', () => {
    const clock = { now: 0 };
    const watch = new SleepWatch(10_000, () => clock.now);

    clock.now += 12_000;
    watch.tick();
    const afterLateTick = watch.slept;
    clock.now += 5 * 60_000;
    watch.tick();

    expect(afterLateTick).toBe(false);
    expect(watch.slept).toBe(true);
  });

  it('counts a sleep that ended since the last tick when it stops', () => {
    const clock = { now: 0 };
    const watch = new SleepWatch(10_000, () => clock.now);
    clock.now += 10 * 60_000;

    expect(watch.stop()).toBe(true);
  });
});
