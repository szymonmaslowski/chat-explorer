import { StoreError } from './errors.js';
import type { EventBus } from './event-bus.js';
import type { RunStore } from './runs.js';
import { askForBriefAndWait, briefAskWaitMs } from './starting-brief.js';
import type { ChatStore } from './store.js';
import { waitUntil } from './wait-until.js';

// How long a split waits for the runner to close the fork's idle engine: a container stops in a few
// seconds, so a runner that takes longer is likely gone or stuck.
export const engineCloseWaitMs = 30_000;

// A split, around the store's transaction: what must happen before it, so that the new fork takes
// everything the fork was, and the fork's Brief after it. The rules are in docs/forks.md.
export class ForkSplits {
  constructor(
    private readonly store: ChatStore,
    private readonly runs: RunStore,
    private readonly bus: EventBus,
    private readonly askWaitMs = briefAskWaitMs,
    private readonly closeWaitMs = engineCloseWaitMs,
  ) {}

  async split(messageId: string, options: { forkId?: string } = {}) {
    const done = options.forkId ? this.store.existingSplit(messageId, options.forkId) : null;
    if (done) return done;
    const forkId = this.store.splittableFork(messageId);
    if (this.store.fork(forkId).coding && !this.runs.runnerOnline()) {
      throw new StoreError(
        'invalid',
        'Start the runner to split a coding fork: it copies the workspace.',
      );
    }
    // The new fork takes the fork's Brief, so one that is behind is brought up to date first,
    // while that is a cheap read of a warm session.
    const { tipMessageId } = this.store.fork(forkId);
    if (tipMessageId && this.askable(forkId, tipMessageId)) {
      await askForBriefAndWait(this.store, this.runs, this.bus, forkId, tipMessageId, {
        waitMs: this.askWaitMs,
      });
    }
    await this.closeEngine(forkId);
    let cut = false;
    const split = this.store.splitFork(messageId, {
      forkId: options.forkId,
      moveSession: (session) => (cut = this.runs.splitSession(session)),
    });
    this.briefAfterSplit(forkId, split.fork.baseMessageId!, cut);
    return split;
  }

  // The fork's Brief is behind the point, and asking its engine costs a read of a warm session.
  private askable(forkId: string, pointId: string) {
    return (
      this.store.forkBrief(forkId)?.coversMessageId !== pointId &&
      this.runs.sessionWarm(forkId) &&
      this.runs.runnerOnline()
    );
  }

  // An idle engine keeps its lease for minutes, and a running engine would go on with the whole
  // session, so the cut and the copy need it gone.
  private async closeEngine(forkId: string) {
    if (!this.runs.requestRestart(forkId)) return;
    const closed = await waitUntil(
      this.bus,
      () => (this.runs.holdsLease(forkId) ? null : true),
      this.closeWaitMs,
    );
    if (!closed) {
      throw new StoreError(
        'invalid',
        "This fork's engine didn't close in time. Try the split again in a moment.",
      );
    }
  }

  // The fork's Brief as of the message it ends at now. Its engine writes it when its session is
  // warm and cut there; otherwise the writer does, from the messages. The fork's next turn never
  // waits for either.
  private briefAfterSplit(forkId: string, lastKeptId: string, cut: boolean) {
    const brief = this.store.forkBrief(forkId);
    if (brief?.coversMessageId === lastKeptId) return;
    if (cut && this.askable(forkId, lastKeptId)) {
      try {
        this.runs.askForBrief(forkId);
        return;
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
      }
    }
    this.runs.queueBriefWrite(forkId, lastKeptId, brief?.updatedAt ?? null);
  }
}
