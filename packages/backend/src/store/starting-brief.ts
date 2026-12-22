import type { EventBus } from './event-bus.js';
import type { RunStore } from './runs.js';
import type { ChatStore } from './store.js';
import { waitUntil } from './wait-until.js';

// How a parent's Brief as of a branch point was found:
// - `covered`: the parent's Brief covers the point;
// - `asked`: the parent's warm session was asked for its Brief first, and it now covers the point;
// - `with-gap`: the parent's Brief ends before the point, so the messages after it go along;
// - `remembered`: the Brief an earlier child of the same point started from.
export type StartingBriefRule = 'covered' | 'asked' | 'with-gap' | 'remembered';

export interface StartingBrief {
  text: string;
  coversMessageId: string;
  rule: StartingBriefRule;
}

// A warm ask is one cached request; the child's first answer waits for it, so not much longer.
export const briefAskWaitMs = 60_000;
// Each entry is one Brief of at most a few thousand characters.
const maxRemembered = 500;

// A fork's Brief as of a point on its path, for a child that starts its first session there. What
// was found for a point is remembered, so the children of one point start alike even after the
// parent's Brief has moved past it. Lost with a daemon restart, after which it's found again by the
// same rules.
export class StartingBriefs {
  private readonly remembered = new Map<string, Omit<StartingBrief, 'rule'>>();
  // By point: a search still waiting for the parent's ask, which later requests share.
  private readonly searches = new Map<string, Promise<StartingBrief | null>>();

  constructor(
    private readonly store: ChatStore,
    private readonly runs: RunStore,
    private readonly bus: EventBus,
    private readonly askWaitMs = briefAskWaitMs,
  ) {}

  // Null when the fork has no Brief that is on its path at or before the point: phase 2's writer
  // will write one, and until then the child gets the parent's messages. Also null for a caller
  // whose `signal` aborts; the search goes on for the others waiting on it. `onWait` is called
  // when the search starts waiting for the fork's ask.
  async asOf(
    forkId: string,
    pointId: string,
    options: { signal?: AbortSignal; onWait?: () => void } = {},
  ): Promise<StartingBrief | null> {
    let search = this.searches.get(pointId);
    if (!search) {
      search = this.find(forkId, pointId, options.onWait).finally(() =>
        this.searches.delete(pointId),
      );
      this.searches.set(pointId, search);
    }
    const { signal } = options;
    if (!signal) return search;
    if (signal.aborted) return null;
    return Promise.race([
      search,
      new Promise<null>((resolve) =>
        signal.addEventListener('abort', () => resolve(null), { once: true }),
      ),
    ]);
  }

  private async find(
    forkId: string,
    pointId: string,
    onWait?: () => void,
  ): Promise<StartingBrief | null> {
    let usable = this.usableBrief(forkId, pointId);
    if (usable && usable.coversMessageId !== pointId && this.askable(forkId, pointId)) {
      if (await this.askAndWait(forkId, pointId, onWait)) {
        usable = this.usableBrief(forkId, pointId);
        if (usable?.coversMessageId === pointId) return this.remember(pointId, usable, 'asked');
      }
    }
    if (usable) {
      return this.remember(
        pointId,
        usable,
        usable.coversMessageId === pointId ? 'covered' : 'with-gap',
      );
    }
    const remembered = this.remembered.get(pointId);
    return remembered ? { ...remembered, rule: 'remembered' } : null;
  }

  // The fork's Brief, when its cover is on the path at or before the point. A Brief with no cover,
  // or one whose cover is after the point or off the path, would tell the child about conversation
  // it never had.
  private usableBrief(forkId: string, pointId: string) {
    const brief = this.store.forkBrief(forkId);
    if (!brief?.coversMessageId) return null;
    const path = this.store.readFork(forkId).messages;
    const point = path.findIndex((message) => message.id === pointId);
    const cover = path.findIndex((message) => message.id === brief.coversMessageId);
    if (point === -1 || cover === -1 || cover > point) return null;
    return { text: brief.text, coversMessageId: brief.coversMessageId };
  }

  // Only a fork whose newest message is the point is asked: asked later, its Brief would also cover
  // what came after. A cold session would be read at full price, so its gap goes along instead.
  private askable(forkId: string, pointId: string) {
    return (
      this.store.fork(forkId).tipMessageId === pointId &&
      this.runs.isIdle(forkId) &&
      this.runs.sessionWarm(forkId)
    );
  }

  private async askAndWait(forkId: string, pointId: string, onWait?: () => void) {
    try {
      this.runs.askForBrief(forkId);
    } catch {
      // Not askable after all, as when the terminal answers the parent.
      return false;
    }
    onWait?.();
    // The ask ends with the Brief, or with the fork idle again when its reply brought none.
    const done = await waitUntil(
      this.bus,
      () =>
        this.store.forkBrief(forkId)?.coversMessageId === pointId || this.runs.isIdle(forkId)
          ? true
          : null,
      this.askWaitMs,
    );
    if (done === null) this.runs.withdrawBriefAsk(forkId);
    return done !== null;
  }

  private remember(
    pointId: string,
    brief: Omit<StartingBrief, 'rule'>,
    rule: StartingBriefRule,
  ): StartingBrief {
    this.remembered.delete(pointId);
    this.remembered.set(pointId, { text: brief.text, coversMessageId: brief.coversMessageId });
    if (this.remembered.size > maxRemembered) {
      this.remembered.delete(this.remembered.keys().next().value!);
    }
    return { ...brief, rule };
  }
}
