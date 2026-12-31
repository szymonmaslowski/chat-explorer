// Tells whether the computer slept while it watched: a timer that ticks every `intervalMs` finds
// the wall clock far further on than that after a sleep, since timers don't run while it sleeps.
export class SleepWatch {
  slept = false;
  private last: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.last = now();
  }

  // A gap this long between ticks is no late timer.
  private get gapMs() {
    return Math.max(3 * this.intervalMs, 60_000);
  }

  start() {
    this.last = this.now();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
    return this;
  }

  tick() {
    const now = this.now();
    if (now - this.last > this.gapMs) this.slept = true;
    this.last = now;
  }

  // A sleep that ended since the last tick counts too.
  stop() {
    this.tick();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this.slept;
  }
}
