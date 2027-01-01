import {
  briefRules,
  chatBriefRulesChange,
  forkBriefRulesChange,
} from '@chat-explorer/shared/brief.js';
import type { SessionStatus } from '@chat-explorer/shared/types.js';
import { StoreError } from './errors.js';
import type { EventBus } from './event-bus.js';
import { attachmentLivenessMs, type ChatStore } from './store.js';
import { type FeedbackResult, type PendingFork } from '@chat-explorer/shared/protocol.js';

interface Waiter {
  explorationId: string;
  shimId: string;
  settle: (result: FeedbackResult) => void;
}

// With a runner in use, the attached session is a runner for its chat: it claims forks with
// leases, and the chat's status without a session follows the runner.
export interface SessionLeases {
  status(explorationId: string): 'working' | 'listening' | 'detached';
  claimForShim(explorationId: string, shimId: string): string[];
  shimFollowUps(explorationId: string, shimId: string): string[];
  runnerOnline(): boolean;
  handToTerminal(forkId: string): string;
}

// A shim long-polls in rounds, so after a round times out there is a short gap before the next one.
const listeningGraceMs = 5_000;

export class FeedbackHub {
  private readonly waiters = new Set<Waiter>();
  private readonly lastPollEndedAt = new Map<string, number>();
  // By chat: when the attached session's last wait for feedback ended, however it ended, or when
  // the session attached, before its first wait.
  private readonly waitEndedAt = new Map<string, number>();
  private readonly lastStatus = new Map<
    string,
    {
      status: SessionStatus;
      runnerOffline: boolean;
      terminalAttached: boolean;
      notListeningSince: number | null;
    }
  >();
  // Notes already handed to the attached session for a topic. Without this a session that never
  // writes one would get the same note back at once on every call, in a loop.
  private readonly handedNotes = new Map<string, { shimId: string; noteIds: Set<string> }>();
  // The newest message of each fork handed to the attached session, so a message that arrives
  // while it works reaches it once, at its next tool call.
  private readonly handedTips = new Map<string, string>();
  // The chat's Brief rules last handed to the attached session, so a change made while it works
  // reaches it once, at its next tool call.
  private readonly handedBriefRules = new Map<string, { shimId: string; instructions: string }>();
  // By chat: each fork's own Brief rules as handed to the attached session with the fork, likewise.
  // A deleted chat's go with it.
  private readonly handedForkBriefRules = new Map<string, Map<string, string>>();
  // By chat: the forks whose Brief the terminal's answer left out of date, with that answer and the
  // session that wrote it. Each is asked for once, with that session's next feedback, while it is
  // warm; a session that took over never wrote the answer. The reminder before the fork's next
  // message is the retry.
  private readonly briefAsksOwed = new Map<
    string,
    Map<string, { shimId: string; answerId: string }>
  >();
  // By chat: the session that ended its turn without waiting for feedback, shown as paused though
  // forks may still wait for it, until it waits for feedback or works again.
  private readonly stoppedShims = new Map<string, string>();
  private readonly statusTimer: NodeJS.Timeout;

  constructor(
    private readonly store: ChatStore,
    private readonly bus: EventBus,
    private readonly now: () => number = Date.now,
    private readonly leases: SessionLeases | null = null,
  ) {
    bus.subscribe((explorationId, event) => {
      if (event.type === 'session.status') return;
      // Deferred so every subscriber sees `submission.queued` before the delivery events it triggers.
      const needsTopic =
        (event.type === 'note.created' || event.type === 'note.updated') &&
        event.note.topic === null;
      if (event.type === 'submission.queued' || needsTopic) {
        queueMicrotask(() => this.wakeWithFeedback(explorationId));
      }
      if (event.type === 'session.attached') {
        this.waitEndedAt.set(explorationId, this.now());
        this.settleOthers(explorationId, event.shimId);
      }
      if (event.type === 'exploration.deleted') {
        this.settleAll(explorationId, { status: 'deleted' });
        this.lastStatus.delete(explorationId);
        this.handedNotes.delete(explorationId);
        this.handedBriefRules.delete(explorationId);
        this.handedForkBriefRules.delete(explorationId);
        this.briefAsksOwed.delete(explorationId);
        this.stoppedShims.delete(explorationId);
        this.waitEndedAt.delete(explorationId);
        return;
      }
      this.refreshStatus(explorationId);
    });
    this.statusTimer = setInterval(() => {
      for (const explorationId of this.lastStatus.keys()) this.refreshStatus(explorationId);
    }, attachmentLivenessMs / 3);
    this.statusTimer.unref();
  }

  waitForFeedback(input: {
    explorationId: string;
    shimId: string;
    waitMs: number;
    signal?: AbortSignal;
  }): Promise<FeedbackResult> {
    this.stoppedShims.delete(input.explorationId);
    const immediate = this.check(input.explorationId, input.shimId);
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const waiter: Waiter = {
        explorationId: input.explorationId,
        shimId: input.shimId,
        settle: (result) => {
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onAbort);
          this.waiters.delete(waiter);
          this.waitEndedAt.set(input.explorationId, this.now());
          if (result.status === 'timeout')
            this.lastPollEndedAt.set(input.explorationId, this.now());
          else this.lastPollEndedAt.delete(input.explorationId);
          resolve(result);
          this.refreshStatus(input.explorationId);
        },
      };
      const timer = setTimeout(() => waiter.settle({ status: 'timeout' }), input.waitMs);
      const onAbort = () => waiter.settle({ status: 'timeout' });
      input.signal?.addEventListener('abort', onAbort);
      this.waiters.add(waiter);
      this.refreshStatus(input.explorationId);
    });
  }

  status(explorationId: string): SessionStatus {
    const attachment = this.store.attachment(explorationId);
    if (!attachment?.live) {
      if (this.leases) return this.leases.status(explorationId);
      return 'detached';
    }
    if (this.isListening(explorationId)) return 'listening';
    if (this.stoppedShims.get(explorationId) === attachment.shimId) return 'paused';
    if (this.store.pendingForks(explorationId).length > 0) return 'working';
    // It answered and works on before waiting for feedback again.
    if (this.leases?.shimFollowUps(explorationId, attachment.shimId).length) return 'working';
    return 'paused';
  }

  // Only with a runner in use: without one, the attached session answers every fork already.
  runnerOffline() {
    return this.leases ? !this.leases.runnerOnline() : false;
  }

  terminalAttached(explorationId: string) {
    return this.store.attachment(explorationId)?.live ?? false;
  }

  // See `notListeningSince` on the snapshot. Only a round that timed out has the next one due; a
  // session the daemon saw no wait of since it started counts from the first time it is asked.
  notListeningSince(explorationId: string) {
    const attachment = this.store.attachment(explorationId);
    if (!attachment?.live || this.hasOpenWait(explorationId, attachment.shimId)) return null;
    let endedAt = this.waitEndedAt.get(explorationId);
    if (endedAt === undefined) {
      endedAt = this.now();
      this.waitEndedAt.set(explorationId, endedAt);
    }
    const roundEndedAt = this.lastPollEndedAt.get(explorationId);
    const nextRoundDue = roundEndedAt !== undefined && this.now() - roundEndedAt < listeningGraceMs;
    return nextRoundDue ? null : endedAt;
  }

  // The session's state as a snapshot or a change set carries it.
  sessionState(explorationId: string) {
    return {
      sessionStatus: this.status(explorationId),
      runnerOffline: this.runnerOffline(),
      terminalAttached: this.terminalAttached(explorationId),
      notListeningSince: this.notListeningSince(explorationId),
    };
  }

  handToTerminal(forkId: string) {
    if (!this.leases) {
      throw new StoreError('invalid', 'No runner is set up, so the terminal answers every fork.');
    }
    this.wakeWithFeedback(this.leases.handToTerminal(forkId));
  }

  refreshStatus(explorationId: string) {
    if (!this.store.hasExploration(explorationId)) return;
    const current = {
      status: this.status(explorationId),
      runnerOffline: this.runnerOffline(),
      terminalAttached: this.terminalAttached(explorationId),
      notListeningSince: this.notListeningSince(explorationId),
    };
    const last = this.lastStatus.get(explorationId);
    if (
      last?.status === current.status &&
      last.runnerOffline === current.runnerOffline &&
      last.terminalAttached === current.terminalAttached &&
      last.notListeningSince === current.notListeningSince
    ) {
      return;
    }
    this.lastStatus.set(explorationId, current);
    this.bus.publish(explorationId, { type: 'session.status', ...current });
  }

  stop() {
    clearInterval(this.statusTimer);
    for (const waiter of this.waiters) waiter.settle({ status: 'timeout' });
  }

  private check(explorationId: string, shimId: string): FeedbackResult | null {
    if (!this.store.hasExploration(explorationId)) return { status: 'deleted' };
    if (this.store.attachment(explorationId)?.shimId !== shimId) return { status: 'detached' };
    this.store.requireAttachedShim(explorationId, shimId);
    // Forks the session holds include ones handed out before and not answered yet, so a session
    // that lost track gets them again.
    const forks = this.heldPendingForks(explorationId, shimId);
    let handed = this.handedNotes.get(explorationId);
    if (handed?.shimId !== shimId) {
      handed = { shimId, noteIds: new Set() };
      this.handedNotes.set(explorationId, handed);
    }
    const notesNeedingTopic = this.store
      .notesNeedingTopic(explorationId)
      .filter((note) => !handed.noteIds.has(note.noteId));
    const briefAsks = this.briefAsks(explorationId, shimId);
    if (forks.length === 0 && notesNeedingTopic.length === 0 && briefAsks.length === 0) return null;
    this.briefAsksOwed.delete(explorationId);
    for (const note of notesNeedingTopic) handed.noteIds.add(note.noteId);
    for (const fork of forks) this.handedTips.set(fork.forkId, fork.inReplyTo);
    this.markNoticesHanded(forks);
    this.markForkBriefRulesHanded(explorationId, forks);
    const instructions = this.store.briefInstructions(explorationId);
    this.handedBriefRules.set(explorationId, { shimId, instructions });
    return {
      status: 'feedback',
      forks,
      // Chat-wide, so once for the whole batch.
      briefRules: briefRules(instructions) || null,
      notesNeedingTopic,
      briefAsks,
      notes: this.store.notesIndex(explorationId),
    };
  }

  // The terminal answered a fork: when that answer left the fork's Brief out of date, the next
  // feedback asks for it, while the session is still warm.
  noteTerminalAnswer(explorationId: string, shimId: string, forkId: string, answerId: string) {
    if (this.store.briefAskAfterTurn(forkId, answerId) === null) return;
    let owed = this.briefAsksOwed.get(explorationId);
    if (!owed) {
      owed = new Map();
      this.briefAsksOwed.set(explorationId, owed);
    }
    owed.set(forkId, { shimId, answerId });
    queueMicrotask(() => this.wakeWithFeedback(explorationId));
  }

  // Asks still worth making: the session wrote that answer, the fork still ends with it (updates
  // after it aside), isn't archived, and its Brief still doesn't cover it.
  private briefAsks(explorationId: string, shimId: string) {
    const owed = [...(this.briefAsksOwed.get(explorationId) ?? [])];
    return owed.flatMap(([forkId, { shimId: answeredBy, answerId }]) => {
      if (answeredBy !== shimId) return [];
      const fork = this.store.fork(forkId);
      if (this.store.replyTipId(forkId) !== answerId || fork.archivedAt !== null) return [];
      const text = this.store.briefAskAfterTurn(forkId, answerId);
      return text ? [{ forkId, inReplyTo: answerId, text }] : [];
    });
  }

  // While the attached session works: the forks it answers, those of them with messages it has not
  // been handed yet, and the Brief rules that changed since it was last handed them: the chat's,
  // and the own rules of the forks it answers. A fork that arrives brings its own rules with it.
  duringWork(explorationId: string, shimId: string) {
    this.stoppedShims.delete(explorationId);
    const working = this.heldPendingForks(explorationId, shimId);
    const arrived = working.filter((fork) => this.handedTips.get(fork.forkId) !== fork.inReplyTo);
    for (const fork of arrived) this.handedTips.set(fork.forkId, fork.inReplyTo);
    this.markNoticesHanded(arrived);
    const forkBriefRules = working
      .filter((fork) => !arrived.includes(fork))
      .flatMap((fork) => {
        const handed = this.forkBriefRulesHanded(explorationId).get(fork.forkId);
        const current = this.store.fork(fork.forkId).briefInstructions;
        if (handed === undefined || handed === current) return [];
        return [{ forkId: fork.forkId, text: forkBriefRulesChange(current) }];
      });
    this.markForkBriefRulesHanded(explorationId, working);
    return {
      working,
      arrived,
      briefRules: this.briefRulesUpdate(explorationId, shimId),
      forkBriefRules,
    };
  }

  // A fork handed again, as to a session that lost track, comes without the notices it had.
  private markNoticesHanded(forks: PendingFork[]) {
    for (const fork of forks) if (fork.notices !== null) this.store.takeNotices(fork.forkId);
  }

  private forkBriefRulesHanded(explorationId: string) {
    let handed = this.handedForkBriefRules.get(explorationId);
    if (!handed) {
      handed = new Map();
      this.handedForkBriefRules.set(explorationId, handed);
    }
    return handed;
  }

  private markForkBriefRulesHanded(explorationId: string, forks: { forkId: string }[]) {
    const handed = this.forkBriefRulesHanded(explorationId);
    for (const { forkId } of forks) handed.set(forkId, this.store.fork(forkId).briefInstructions);
  }

  private briefRulesUpdate(explorationId: string, shimId: string) {
    const handed = this.handedBriefRules.get(explorationId);
    const current = this.store.briefInstructions(explorationId);
    if (handed?.shimId !== shimId || handed.instructions === current) return null;
    handed.instructions = current;
    return chatBriefRulesChange(current);
  }

  private heldPendingForks(explorationId: string, shimId: string) {
    const held = this.leases ? new Set(this.leases.claimForShim(explorationId, shimId)) : null;
    if (!held) this.store.deliverQueued(explorationId);
    return this.store.pendingForks(explorationId).filter((fork) => !held || held.has(fork.forkId));
  }

  // Whether the session has a wait for feedback open now. A call the agent moved to the background
  // counts while its request is open; the gap after a round that timed out doesn't, as a session
  // that ends its turn there has stopped listening.
  hasOpenWait(explorationId: string, shimId: string) {
    return [...this.waiters].some(
      (waiter) => waiter.explorationId === explorationId && waiter.shimId === shimId,
    );
  }

  // The session ended its turn without waiting for feedback again.
  noteStopped(explorationId: string, shimId: string) {
    this.stoppedShims.set(explorationId, shimId);
    this.refreshStatus(explorationId);
  }

  private isListening(explorationId: string) {
    const hasWaiter = [...this.waiters].some((waiter) => waiter.explorationId === explorationId);
    const lastEnded = this.lastPollEndedAt.get(explorationId);
    return hasWaiter || (lastEnded !== undefined && this.now() - lastEnded < listeningGraceMs);
  }

  private wakeWithFeedback(explorationId: string) {
    for (const waiter of [...this.waiters]) {
      if (waiter.explorationId !== explorationId) continue;
      const result = this.check(explorationId, waiter.shimId);
      if (result) waiter.settle(result);
    }
  }

  private settleOthers(explorationId: string, attachedShimId: string) {
    for (const waiter of [...this.waiters]) {
      if (waiter.explorationId === explorationId && waiter.shimId !== attachedShimId) {
        waiter.settle({ status: 'detached' });
      }
    }
  }

  private settleAll(explorationId: string, result: FeedbackResult) {
    for (const waiter of [...this.waiters]) {
      if (waiter.explorationId === explorationId) waiter.settle(result);
    }
  }
}
