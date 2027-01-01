import type { BriefToWrite } from '@chat-explorer/shared/protocol.js';
import { briefToWrite, writtenBriefText } from './brief-writer.js';
import type { EventBus } from './event-bus.js';
import type { RunStore } from './runs.js';
import type { ChatStore } from './store.js';
import { waitUntil } from './wait-until.js';

// How a parent's Brief as of a branch point was found:
// - `covered`: the parent's Brief covers the point;
// - `asked`: the parent's warm session was asked for its Brief first, and it now covers the point;
// - `with-gap`: the parent's Brief ends before the point, so the messages after it go along;
// - `remembered`: the Brief an earlier child of the same point started from;
// - `written`: a Brief the writer wrote as of the point.
export type StartingBriefRule = 'covered' | 'asked' | 'with-gap' | 'remembered' | 'written';

export interface StartingBrief {
  text: string;
  coversMessageId: string;
  rule: StartingBriefRule;
}

// A warm ask is one cached request; the child's first answer waits for it, so not much longer.
export const briefAskWaitMs = 60_000;
// A completion in a short-lived container: its start, and one reply of a few hundred tokens.
export const briefWriteWaitMs = 120_000;
// After a write failed, a point's children go without a Brief for this long before it's tried again.
const writeRetryMs = 10 * 60_000;
// Each entry is one Brief of at most a few thousand characters.
const maxRemembered = 500;

// One search for a branch point, shared by the children that start there at the same time.
interface Search {
  result: Promise<StartingBrief | null>;
  // True once the fork was asked and the search waits for its Brief.
  waiting: boolean;
  callers: number;
  onWaits: Set<() => void>;
  // Aborted when the last caller leaves, which ends the wait.
  stop: AbortController;
}

// A Brief being written as of a point, by the runner of the child that asked first.
interface Writing {
  forkId: string;
  // The fork's Brief when the writer started: its `updated_at`, or null when it had none, in which
  // case the written one is kept for the fork too.
  briefSince: number | null;
  done: Promise<void>;
  finish: () => void;
}

// Asks the fork for its Brief on its session, with the on-demand ask, and waits until the Brief
// covers the point, or until the fork is idle again when its reply brought none, at most `waitMs`.
// The ask counts from the request until the end of the turn that answers it, so the fork looking
// idle before that turn starts doesn't end the wait. An ask the runner hasn't taken by then is
// withdrawn: asked later, the fork's cache may have run out. False when the fork can't be asked,
// as when the terminal answers it, or the wait ran out.
export async function askForBriefAndWait(
  store: ChatStore,
  runs: RunStore,
  bus: EventBus,
  forkId: string,
  pointId: string,
  options: { waitMs: number; signal?: AbortSignal; onAsked?: () => void },
) {
  try {
    runs.askForBrief(forkId);
  } catch {
    return false;
  }
  options.onAsked?.();
  const done = await waitUntil(
    bus,
    () =>
      store.forkBrief(forkId)?.coversMessageId === pointId || runs.isIdle(forkId) ? true : null,
    options.waitMs,
    options.signal,
  );
  if (done === null) runs.withdrawBriefAsk(forkId);
  return done !== null;
}

// A fork's Brief as of a point on its path, for a child that starts its first session there. What
// was found for a point is remembered, so the children of one point start alike even after the
// parent's Brief has moved past it. Lost with a daemon restart, after which it's found again by the
// same rules.
export class StartingBriefs {
  private readonly remembered = new Map<
    string,
    Omit<StartingBrief, 'rule'> & { written: boolean }
  >();
  // By point.
  private readonly writing = new Map<string, Writing>();
  private readonly failedWrites = new Map<string, number>();
  // By point: a search still waiting for the parent's ask, which later requests share.
  private readonly searches = new Map<string, Search>();

  constructor(
    private readonly store: ChatStore,
    private readonly runs: RunStore,
    private readonly bus: EventBus,
    private readonly askWaitMs = briefAskWaitMs,
    private readonly writeWaitMs = briefWriteWaitMs,
    private readonly now: () => number = Date.now,
  ) {}

  // When no Brief was found for the point: the Brief to write, for the caller whose runner writes
  // it, and then hands it to `written`. A caller that comes while another's runner writes waits for
  // that, and gets null, as after a failed write; it then searches again. A point whose write
  // failed lately gets null at once, so the child goes ahead without a Brief.
  async toWrite(
    forkId: string,
    pointId: string,
    options: { signal?: AbortSignal; onWait?: () => void } = {},
  ): Promise<BriefToWrite | null> {
    if (!this.store.readFork(forkId).messages.some((message) => message.id === pointId)) {
      return null;
    }
    const failedAt = this.failedWrites.get(pointId);
    if (failedAt !== undefined && this.now() - failedAt < writeRetryMs) return null;
    const running = this.writing.get(pointId);
    if (running) {
      options.onWait?.();
      const { signal } = options;
      await (signal
        ? Promise.race([
            running.done,
            new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
          ])
        : running.done);
      return null;
    }
    let finish = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    const writing: Writing = {
      forkId,
      briefSince: this.store.forkBrief(forkId)?.updatedAt ?? null,
      done,
      finish,
    };
    this.writing.set(pointId, writing);
    // A runner that never sends the Brief back would hold the point's other children forever.
    const expiry = setTimeout(() => this.written(forkId, pointId, null), this.writeWaitMs);
    expiry.unref?.();
    void done.then(() => clearTimeout(expiry));
    return briefToWrite(this.store, forkId, pointId);
  }

  // The writer's reply for the point, or null when it failed. A usable Brief is remembered for the
  // point's children, and kept for the fork too when it had no Brief and still has none.
  written(forkId: string, pointId: string, reply: string | null) {
    const writing = this.writing.get(pointId);
    if (!writing || writing.forkId !== forkId) return;
    this.writing.delete(pointId);
    // The point's other children wait for this with no time limit of their own.
    try {
      const text = reply === null ? null : writtenBriefText(reply);
      if (text === null) {
        for (const [failedPoint, failedAt] of this.failedWrites) {
          if (this.now() - failedAt >= writeRetryMs) this.failedWrites.delete(failedPoint);
        }
        this.failedWrites.set(pointId, this.now());
        console.warn(`No Brief was written for fork ${forkId} as of ${pointId}.`);
      } else {
        this.failedWrites.delete(pointId);
        this.remember(pointId, { text, coversMessageId: pointId }, 'written');
        console.info(
          `Wrote the Brief of fork ${forkId} as of ${pointId}: ${text.length} characters.`,
        );
        if (writing.briefSince === null) {
          this.store.keepWrittenBrief(forkId, pointId, text, null);
        }
      }
    } finally {
      writing.finish();
    }
  }

  // Null when the fork has no Brief that is on its path at or before the point: phase 2's writer
  // will write one, and until then the child gets the parent's messages. Also null for a caller
  // whose `signal` aborts; the search goes on for the others waiting on it, and once none is left,
  // the ask is withdrawn. `onWait` is called while the search waits for the fork's ask, for every
  // caller, including one that joins a search already waiting.
  async asOf(
    forkId: string,
    pointId: string,
    options: { signal?: AbortSignal; onWait?: () => void } = {},
  ): Promise<StartingBrief | null> {
    const { signal, onWait } = options;
    if (signal?.aborted) return null;
    let search = this.searches.get(pointId);
    if (!search) {
      const created: Search = {
        waiting: false,
        callers: 0,
        onWaits: new Set(),
        stop: new AbortController(),
        result: Promise.resolve(null),
      };
      search = created;
      this.searches.set(pointId, created);
      created.result = this.find(forkId, pointId, created).finally(() =>
        this.searches.delete(pointId),
      );
    }
    const joined = search;
    joined.callers += 1;
    if (onWait) {
      if (joined.waiting) onWait();
      else joined.onWaits.add(onWait);
    }
    const leave = () => {
      joined.callers -= 1;
      if (onWait) joined.onWaits.delete(onWait);
      if (joined.callers === 0) joined.stop.abort();
    };
    if (!signal) return joined.result.finally(leave);
    return Promise.race([
      joined.result,
      new Promise<null>((resolve) =>
        signal.addEventListener('abort', () => resolve(null), { once: true }),
      ),
    ]).finally(leave);
  }

  private async find(forkId: string, pointId: string, search: Search) {
    let usable = this.usableBrief(forkId, pointId);
    if (usable && usable.coversMessageId !== pointId && this.askable(forkId, pointId)) {
      if (await this.askAndWait(forkId, pointId, search)) {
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
    if (!remembered) return null;
    return {
      text: remembered.text,
      coversMessageId: remembered.coversMessageId,
      rule: remembered.written ? ('written' as const) : ('remembered' as const),
    };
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

  private askAndWait(forkId: string, pointId: string, search: Search) {
    return askForBriefAndWait(this.store, this.runs, this.bus, forkId, pointId, {
      waitMs: this.askWaitMs,
      // It stops early once every caller went away.
      signal: search.stop.signal,
      onAsked: () => {
        search.waiting = true;
        for (const onWait of search.onWaits) onWait();
      },
    });
  }

  private remember(
    pointId: string,
    brief: Omit<StartingBrief, 'rule'>,
    rule: StartingBriefRule,
  ): StartingBrief {
    this.remembered.delete(pointId);
    this.remembered.set(pointId, {
      text: brief.text,
      coversMessageId: brief.coversMessageId,
      written: rule === 'written',
    });
    if (this.remembered.size > maxRemembered) {
      this.remembered.delete(this.remembered.keys().next().value!);
    }
    return { ...brief, rule };
  }
}
