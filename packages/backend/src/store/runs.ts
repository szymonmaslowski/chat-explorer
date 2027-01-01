import { randomBytes } from 'node:crypto';
import type { Database } from '../db/database.js';
import {
  toActivity,
  isShimRunnerId,
  shimRunnerId,
  toForkRun,
  type ActivityRow,
  type ForkRunRow,
  type MessageRow,
} from '../db/rows.js';
import {
  backgroundTaskCommandLength,
  type ActivityKind,
  type BackgroundTask,
  type CodingCapacity,
  type ForkRun,
  type RunnerCapabilities,
} from '@chat-explorer/shared/types.js';
import { appendsToOpenAnswer, type OpenAnswer } from './answer-parts.js';
import { StoreError } from './errors.js';
import { withFactoryRun } from './building-status.js';
import { FactoryStore } from './factory.js';
import type { EventBus } from './event-bus.js';
import { newId } from './ids.js';
import { workspaceCopyNotice, type ChatStore, type SplitSession } from './store.js';
import { briefToWrite, writtenBriefText } from './brief-writer.js';
import { briefWriteWaitMs } from './starting-brief.js';
import {
  type BriefWrite,
  type Lease,
  type PendingMessage,
  type RunUsage,
  type SessionEntry,
} from '@chat-explorer/shared/protocol.js';
import {
  briefRulesChange,
  briefTooLongNote,
  tooLongBrief,
  tooLongBriefShownLength,
} from '@chat-explorer/shared/brief.js';
import { keptToolResult } from '@chat-explorer/shared/tool-result.js';

export const leaseMs = 60_000;

interface RunnerReports {
  capacity: CodingCapacity | null;
  capabilities: RunnerCapabilities;
}
// A runner that asked for work within this time, or holds a lease, counts as online.
const runnerOnlineMs = 90_000;
// After this many attempts that died before answering, the fork waits for Retry.
export const maxFailedAttempts = 3;
const maxUpdateLines = 10;
// How many of a fork's missed updates its next turn hears, and how much of each.
const maxMissedUpdates = 10;
const missedUpdateLength = 2_000;
// The cache lifetime assumed for an engine that doesn't report one: the shortest a provider offers,
// so a wrong guess only costs a cold read, and only when the session is asked.
export const defaultCacheLifetimeMs = 5 * 60_000;
// A terminal session that answered and then made no step for this long has stopped working, as
// when the user interrupted it without it waiting for feedback again.
export const followUpIdleMs = 10 * 60_000;

export interface Job {
  forkId: string;
  explorationId: string;
  leaseId: string;
}

const noLease = {
  lease_id: null,
  runner_id: null,
  lease_expires_at: null,
  tools_token: null,
  stop_requested: 0,
} as const;

// The user messages of a fork after this rowid have not been answered: after the newest one a turn
// answered, or for a fork no runner has answered yet, after its newest answer. An update answers
// nothing.
const unansweredAfter = `COALESCE(
  (SELECT rowid FROM messages WHERE id = fork_runs.input_cursor),
  (SELECT max(rowid) FROM messages
    WHERE fork_id = forks.id AND role = 'assistant' AND kind = 'reply'),
  0
)`;

// The agent loop's side of the store: which forks need an answer, the lease of the runner working
// on each, the user messages it has not answered yet, and what it reports back.
export class RunStore {
  private lastRunnerSeenAt = 0;
  // The runner the daemon started last, or null while none was started, as in tests.
  private expectedRunnerId: string | null = null;
  // Forks whose container should be replaced, by lease: a new lease is a new container already.
  private readonly restarts = new Set<string>();
  // Leases whose engine is being asked for the fork's Brief: its reply is the Brief alone, so
  // add_part posts nothing meanwhile.
  private readonly askingBrief = new Set<string>();
  // By lease: the Brief rules the engine's standing instructions hold, the chat's and the fork's,
  // which it got when it started. A change reaches a running engine once, in front of its next message.
  private readonly briefRulesSeen = new Map<string, string>();
  // By lease: the ask once more, when the reply to the ask had a Brief over the limit. It is asked
  // at most once a turn (briefAskRetried), so a Brief that stays too long can't loop.
  private readonly briefAskRetry = new Map<string, string>();
  private readonly briefAskRetried = new Set<string>();
  // Forks the reader asked for a fresh Brief, waiting for the runner to ask the fork's engine. Lost
  // with a daemon restart; the reader can ask again.
  private readonly briefAsks = new Set<string>();
  // Forks whose engine took the reader's ask and hasn't ended that turn yet. The run is still idle
  // until the turn starts, so without this the ask would look over before it began.
  private readonly briefAsksTaken = new Set<string>();
  // By fork: when its engine last made a request, and how long the provider keeps that request's
  // cache. Lost with a daemon restart, after which every session counts as cold.
  private readonly lastRequests = new Map<string, { at: number; cacheLifetimeMs: number | null }>();
  // By fork: a Brief for the writer to write, and when a runner took it. Lost with a daemon
  // restart, after which the fork writes its own Brief with its next reply.
  private readonly briefWrites = new Map<
    string,
    { pointId: string; briefSince: number | null; takenAt: number | null }
  >();
  private readonly runnerReports: {
    [Kind in keyof RunnerReports]?: { value: RunnerReports[Kind]; at: number };
  } = {};

  // Forks a terminal session answered and keeps holding while it works on before waiting for
  // feedback again, so its steps show under the answer: the answer's id and the last step's time.
  private readonly followUps = new Map<string, { answerId: string; lastStepAt: number }>();

  // Forks the user handed to the attached terminal session while the runner was offline, with that
  // session's id. The fork's next claim, by anyone, uses the hand-over up, and a session that
  // attaches later doesn't inherit it.
  private readonly handedToTerminal = new Map<string, string>();

  // By lease: the newest answer posted since the last end of a turn. The turn's session entry is
  // kept on it, or, for a turn that posted nothing, on the newest message the turn answered.
  private readonly turnAnswers = new Map<string, string>();

  // Per runner fork, where its steps are stored: under the message the runner reports, or, once
  // the run posted an answer mid-turn or the reader forked at that message, under that answer or
  // fork, so the steps that follow show below it. `from` is the message the runner reports steps
  // under; a new one (the reader sent a message) starts over. `base` is the message the current
  // section hangs under, `target` its id (a message, or a fork made there), `seenAt` when the
  // newest fork there was made.
  private readonly stepAnchors = new Map<
    string,
    { leaseId: string; from?: string; base: string; target: string; seenAt: number }
  >();

  // Per runner fork, the answer its parts go into while it stays open (answer-parts.ts).
  private readonly openAnswers = new Map<string, OpenAnswer>();
  // Per runner fork, the background tasks its engine runs, as the lease holding it last reported.
  // A run shows them only while that lease holds the fork.
  private readonly backgroundTasks = new Map<
    string,
    { leaseId: string; tasks: BackgroundTask[] }
  >();

  // The forks' factory runs, which restart a fork's container when a run starts and ends.
  readonly factory: FactoryStore;
  // Per fork, the lease whose container mounts the workspace read-only.
  private readonly readOnlyLeases = new Map<string, string>();

  constructor(
    private readonly db: Database,
    private readonly bus: EventBus,
    private readonly chats: ChatStore,
    private readonly now: () => number = Date.now,
  ) {
    chats.backgroundTasksOf = (row) => this.backgroundTasksOf(row);
    chats.activeFactoryRunOf = (forkId) => this.factory.activeRun(forkId);
    this.factory = new FactoryStore(
      db,
      chats,
      bus,
      {
        restart: (forkId) => this.requestRestart(forkId),
        writing: (forkId) => this.holdsWritableWorkspace(forkId),
        heldByTerminal: (forkId) => {
          const row = this.liveLease(forkId);
          return row !== null && toForkRun(row).heldByTerminal;
        },
      },
      now,
    );
    // However a Brief is kept (a reply, the ask, the terminal, the writer), a too-long one before it
    // is done with.
    bus.subscribe((_explorationId, event) => {
      if (event.type === 'brief.updated') this.setTooLongBrief(event.brief.forkId, null);
      // A factory run that starts, moves on or ends changes its fork's status.
      if (event.type === 'factory-run.updated') this.publishForkRun(event.run.forkId);
    });
  }

  // In a chat with a live terminal session attached, the session answers the main fork and the
  // runner the others. A fork the user handed to the session, as `attachedShimId`, is its too.
  claimable(attachedShimId?: string) {
    return this.db
      .all<{ fork_id: string; exploration_id: string }>(
        `SELECT forks.id AS fork_id, forks.exploration_id FROM forks
         JOIN explorations ON explorations.id = forks.exploration_id
         LEFT JOIN fork_runs ON fork_runs.fork_id = forks.id
         WHERE explorations.deleted_at IS NULL
           AND (fork_runs.lease_id IS NULL OR fork_runs.lease_expires_at <= ?)
           AND (fork_runs.status IS NULL OR fork_runs.status != 'failed')
           -- A session copied from a fork whose engine runs could change while it is copied.
           AND NOT EXISTS (
             SELECT 1 FROM fork_runs AS source
             WHERE source.fork_id = fork_runs.session_copy_from
               AND source.lease_id IS NOT NULL AND source.lease_expires_at > ?
           )
           -- Nor may a workspace another fork's runner is to copy.
           AND NOT EXISTS (SELECT 1 FROM fork_runs AS copy WHERE copy.workspace_copy_from = forks.id)
           AND (
             EXISTS (
               SELECT 1 FROM messages
               WHERE messages.fork_id = forks.id AND messages.role = 'user'
                 AND messages.rowid > ${unansweredAfter}
             )
             OR EXISTS (
               SELECT 1 FROM submissions WHERE fork_id = forks.id AND status = 'queued'
             )
             OR forks.id IN (SELECT value FROM json_each(?))
             OR (fork_runs.workspace_copy_from IS NOT NULL AND ?)
           )
         ORDER BY forks.created_at, forks.rowid`,
        this.now(),
        this.now(),
        // An ask for a fresh Brief is the runner's: the terminal has no way to ask it. So is a
        // workspace copy.
        JSON.stringify(attachedShimId === undefined ? [...this.briefAsks] : []),
        attachedShimId === undefined ? 1 : 0,
      )
      .filter((row) => this.answerable(row.fork_id, row.exploration_id, attachedShimId))
      .map((row) => ({ forkId: row.fork_id, explorationId: row.exploration_id }));
  }

  // The reader's ask for a fresh Brief, which the runner puts to the fork's engine on the same
  // session, claiming the fork for it when no engine runs.
  askForBrief(forkId: string) {
    const fork = this.chats.requireWritableFork(forkId);
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row?.session_id) {
      throw new StoreError('invalid', 'This fork has no session to ask yet: send it a message.');
    }
    if (row.status === 'failed') {
      throw new StoreError('invalid', "The fork's run failed: retry it first.");
    }
    if (row.status !== 'idle') {
      throw new StoreError('invalid', 'The fork is working: its Brief comes with its reply.');
    }
    if (!this.answerable(forkId, fork.exploration_id)) {
      throw new StoreError('invalid', 'The terminal answers this fork: ask it there.');
    }
    this.briefAsks.add(forkId);
    // Wakes a runner waiting for the fork's input, as any change to its run does.
    this.publishRun(forkId);
  }

  // The ask, with the newest message of the fork, which its engine has already seen.
  takeBriefAsk(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    if (!this.briefAsks.delete(forkId)) return null;
    const ask = this.chats.briefAskOnDemand(forkId);
    if (!ask) return null;
    this.askingBrief.add(leaseId);
    this.briefAsksTaken.add(forkId);
    // The reader asks again after a reply that was too long: the agent hears how long it was.
    const tooLong = toForkRun(row).tooLongBrief;
    return tooLong ? { ...ask, text: `${briefTooLongNote(tooLong.length)}\n\n${ask.text}` } : ask;
  }

  // An ask nobody waits for any more, withdrawn while the runner hasn't taken it: asked later, the
  // fork's cache may have run out. False once the runner took it.
  withdrawBriefAsk(forkId: string) {
    return this.briefAsks.delete(forkId);
  }

  hasBriefAsk(forkId: string) {
    return this.briefAsks.has(forkId);
  }

  // The fork is idle and nothing is asked of it: any ask of its Brief is over.
  isIdle(forkId: string) {
    if (this.briefAsks.has(forkId) || this.briefAsksTaken.has(forkId)) return false;
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    return (row?.status ?? 'idle') === 'idle';
  }

  // Whether the fork's session would still be read from the provider's cache, so asking it costs a
  // tenth of a cold read.
  sessionWarm(forkId: string) {
    const last = this.lastRequests.get(forkId);
    if (!last) return false;
    return this.now() - last.at < (last.cacheLifetimeMs ?? defaultCacheLifetimeMs);
  }

  runnerSeen() {
    this.lastRunnerSeenAt = this.now();
  }

  // Only one runner works for a daemon: the one it started last. A runner left over from an
  // earlier daemon, or from before a restart, would otherwise claim forks next to it.
  expectRunner(runnerId: string) {
    this.expectedRunnerId = runnerId;
  }

  isReplacedRunner(runnerId: string | undefined) {
    return this.expectedRunnerId !== null && runnerId !== this.expectedRunnerId;
  }

  // How the chat looks from the runner's side: working while one of its forks is answered,
  // listening while a runner is around, detached otherwise.
  status(explorationId: string): 'working' | 'listening' | 'detached' {
    const working = this.db.get<{ fork_id: string }>(
      "SELECT fork_id FROM fork_runs WHERE exploration_id = ? AND status = 'working' LIMIT 1",
      explorationId,
    );
    if (working) return 'working';
    return this.runnerOnline() ? 'listening' : 'detached';
  }

  // The runner repeats its reports while it runs, so one that went away stops counting.
  saveRunnerReport<Kind extends keyof RunnerReports>(kind: Kind, value: RunnerReports[Kind]) {
    this.runnerReports[kind] = { value, at: this.now() } as (typeof this.runnerReports)[Kind];
  }

  // Null while no runner is around, or its runner doesn't code.
  currentCodingCapacity() {
    const reported = this.runnerReports.capacity;
    return reported && this.runnerOnlineSince(reported.at) ? reported.value : null;
  }

  // The last report even from a runner that went away, with whether it still counts, so the page
  // can show the choices as of then.
  lastCapabilities() {
    const reported = this.runnerReports.capabilities;
    if (!reported) return null;
    return {
      capabilities: reported.value,
      reportedAt: reported.at,
      current: this.runnerOnlineSince(reported.at),
    };
  }

  private runnerOnlineSince(at: number) {
    return this.now() - at < runnerOnlineMs;
  }

  // A full runner stops asking for work, but its heartbeats keep its leases, so it still counts.
  runnerOnline() {
    if (this.now() - this.lastRunnerSeenAt < runnerOnlineMs) return true;
    return (
      this.db.get<{ found: number }>(
        `SELECT 1 AS found FROM fork_runs
         WHERE lease_id IS NOT NULL AND runner_id NOT LIKE 'shim:%' AND lease_expires_at > ?`,
        this.now(),
      ) !== undefined
    );
  }

  // A lease that expired without being released belonged to a run that died: that attempt failed.
  claim(forkId: string, runnerId: string, attachedShimId?: string): Lease | null {
    this.deliverNewForks(forkId);
    const claimed = this.db.transaction(() => {
      const fork = this.claimable(attachedShimId).find((candidate) => candidate.forkId === forkId);
      if (!fork) return null;
      this.handedToTerminal.delete(forkId);
      const row = this.ensureRow(forkId, fork.explorationId);
      let failedAttempts = row.failed_attempts;
      const died = row.lease_id !== null;
      if (died) {
        this.briefAsksTaken.delete(forkId);
        failedAttempts += 1;
        this.interrupt(row);
      }
      // A lease that ran out while idle belongs to a turn that ended normally, and a terminal
      // session's lease is not a runner cut off mid-turn.
      const cutOff =
        (died && row.status !== 'idle' && !isShimRunnerId(row.runner_id)) || row.cut_off === 1;
      if (failedAttempts >= maxFailedAttempts) {
        this.update(forkId, {
          ...noLease,
          failed_attempts: failedAttempts,
          status: 'failed',
          status_detail: 'The runner stopped answering three times.',
        });
        return null;
      }
      const leaseId = newId();
      const toolsToken = randomBytes(24).toString('base64url');
      this.update(forkId, {
        lease_id: leaseId,
        runner_id: runnerId,
        lease_expires_at: this.now() + leaseMs,
        tools_token: toolsToken,
        attempt: row.attempt + 1,
        failed_attempts: failedAttempts,
        cut_off: cutOff ? 1 : 0,
        status: 'working',
        status_detail: null,
      });
      return {
        forkId,
        explorationId: fork.explorationId,
        leaseId,
        attempt: row.attempt + 1,
        sessionId: row.session_id,
        toolsToken,
        cutOff,
        sessionCopyFrom: row.session_copy_from,
        cutAtEntryId: row.cut_at_entry_id,
        workspaceCopyFrom: row.workspace_copy_from,
      };
    });
    this.publishRun(forkId);
    return claimed;
  }

  // A submission that starts a new fork waits on the fork it came from, which then looks like it
  // needs an answer. Delivering it creates the new fork, which does.
  private deliverNewForks(forkId: string) {
    const startsAFork = this.db.get<{ exploration_id: string }>(
      "SELECT exploration_id FROM submissions WHERE fork_id = ? AND status = 'queued' AND new_fork = 1",
      forkId,
    );
    if (startsAFork) this.chats.deliverQueued(startsAFork.exploration_id);
  }

  // A runner that slept through its lease keeps it, unless another runner claimed the fork since.
  // The answer says whether the reader asked to stop.
  heartbeat(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    this.db.run(
      'UPDATE fork_runs SET lease_expires_at = ? WHERE fork_id = ?',
      this.now() + leaseMs,
      forkId,
    );
    return { stop: row.stop_requested === 1 };
  }

  stopRequested(forkId: string, leaseId: string) {
    return this.requireLease(forkId, leaseId).stop_requested === 1;
  }

  // Only a fork a runner is working on can be stopped; a terminal session never reads the flag.
  requestStop(forkId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row?.lease_id || toForkRun(row).heldByTerminal) return false;
    this.update(forkId, { stop_requested: 1 });
    this.publishRun(forkId);
    return true;
  }

  // A fresh container for a fork whose runner holds one, such as after a credential changed in the
  // runner's config. The runner lets the old one go once no turn runs, and the next message starts
  // the new one, resuming the session.
  requestRestart(forkId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row?.lease_id || toForkRun(row).heldByTerminal) return false;
    this.restarts.add(row.lease_id);
    this.bus.publish(row.exploration_id, { type: 'fork-run.updated', run: this.runOf(row) });
    return true;
  }

  // The lease of a fork whose container got its workspace read-only, for a factory run.
  markWorkspaceReadOnly(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    this.readOnlyLeases.set(forkId, leaseId);
  }

  private liveLease(forkId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    return row?.lease_id && (row.lease_expires_at ?? 0) > this.now() ? row : null;
  }

  // Whether something holding the fork now can write its workspace: a terminal session, or a
  // container started read-write. One whose runner died stops counting when its lease runs out.
  holdsWritableWorkspace(forkId: string) {
    const row = this.liveLease(forkId);
    if (!row) return false;
    if (toForkRun(row).heldByTerminal) return true;
    return this.readOnlyLeases.get(forkId) !== row.lease_id;
  }

  // Read once: the runner acts on it.
  takeRestart(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    return this.restarts.delete(leaseId);
  }

  restartRequested(leaseId: string) {
    return this.restarts.has(leaseId);
  }

  // A fork the runner still holds that an attached terminal session answers now, as when the
  // session attached again after the runner took the main fork while it was away. The runner's
  // container lets it go once no turn runs, so the next message reaches the session instead of
  // the container left idling with the lease.
  owedToTerminal(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    if (isShimRunnerId(row.runner_id) || !this.isIdle(forkId)) return false;
    return !this.answerable(forkId, row.exploration_id);
  }

  // An idle engine another fork waits on to copy its session, as the new half of a split with
  // something to answer does: it lets its container go, so the copy needn't wait for it to close
  // on its own.
  owedToSessionCopy(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    if (isShimRunnerId(row.runner_id) || !this.isIdle(forkId)) return false;
    return this.db
      .all<{ fork_id: string }>('SELECT fork_id FROM fork_runs WHERE session_copy_from = ?', forkId)
      .some((copy) => this.hasWork(copy.fork_id));
  }

  private hasWork(forkId: string) {
    const queued = this.db.get<{ found: number }>(
      "SELECT 1 AS found FROM submissions WHERE fork_id = ? AND status = 'queued'",
      forkId,
    );
    return queued !== undefined || this.hasUnanswered(forkId) || this.briefAsks.has(forkId);
  }

  // The runner stopped the turn: the messages it had count as handled, without an answer, and
  // the fork is free again.
  stopped(forkId: string, leaseId: string, upToMessageId: string | null) {
    this.requireLease(forkId, leaseId);
    this.forgetLease(forkId, leaseId);
    // A fork stopped before its engine had its messages, such as while it waited for memory or for
    // a credential, never handed them over. They count as handled all the same, or the fork would
    // be claimed again for them.
    const handled = upToMessageId ?? this.pendingInput(forkId, leaseId).at(-1)?.id ?? null;
    this.update(forkId, {
      ...noLease,
      ...(handled ? { input_cursor: handled } : {}),
      failed_attempts: 0,
      cut_off: 0,
      status: 'idle',
      status_detail: null,
    });
    this.publishRun(forkId);
  }

  // Submissions wait in the queue, where the reader can still cancel them, until the runner takes
  // them as the fork's input. `afterMessageId` skips what the runner already handed to its engine
  // during the turn.
  pendingInput(forkId: string, leaseId: string, afterMessageId?: string): PendingMessage[] {
    const row = this.requireLease(forkId, leaseId);
    this.chats.deliverQueued(row.exploration_id);
    return this.db
      .all<MessageRow>(
        `SELECT messages.* FROM messages
         JOIN forks ON forks.id = messages.fork_id
         LEFT JOIN fork_runs ON fork_runs.fork_id = forks.id
         WHERE forks.id = ? AND messages.role = 'user' AND messages.rowid > ${unansweredAfter}
           AND messages.rowid > COALESCE((SELECT rowid FROM messages WHERE id = ?), 0)
         ORDER BY messages.rowid`,
        forkId,
        afterMessageId ?? null,
      )
      .map((row) => ({ id: row.id, text: this.chats.messageText(row) }));
  }

  startTurn(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    this.update(forkId, { status: 'working', status_detail: null });
    this.publishRun(forkId);
  }

  // Every message handed to the engine up to `upToMessageId` is answered once its turn ends. With
  // `more`, messages sent after the turn began are still to be answered, by a turn that follows:
  // the fork keeps answering, and they stay unhandled until that turn ends.
  // When the turn left the fork's Brief out of date, the runner asks for it at once, on the same
  // session; the fork stays working until that ask's turn ends too, with `askedBrief`, which asks
  // nothing more.
  finishTurn(
    forkId: string,
    leaseId: string,
    upToMessageId: string,
    options: { more?: boolean; askedBrief?: boolean; sessionEntry?: SessionEntry } = {},
  ) {
    this.requireLease(forkId, leaseId);
    if (options.sessionEntry) {
      this.keepSessionEntry(this.turnAnswers.get(leaseId) ?? upToMessageId, options.sessionEntry);
    }
    this.turnAnswers.delete(leaseId);
    // The next turn starts an answer of its own.
    if (this.openAnswers.get(forkId)?.leaseId === leaseId) this.openAnswers.delete(forkId);
    // A turn's end looks after the Brief itself, so an ask the reader made meanwhile is done.
    if (!options.more) {
      this.briefAsks.delete(forkId);
      this.briefAsksTaken.delete(forkId);
    }
    let briefAsk: string | null = null;
    if (options.askedBrief) {
      briefAsk = this.briefAskRetry.get(leaseId) ?? null;
      this.briefAskRetry.delete(leaseId);
      if (briefAsk) this.briefAskRetried.add(leaseId);
    } else if (!options.more) {
      this.briefAskRetried.delete(leaseId);
      briefAsk = this.chats.briefAskAfterTurn(forkId, upToMessageId);
    }
    this.update(forkId, {
      input_cursor: upToMessageId,
      failed_attempts: 0,
      cut_off: 0,
      status: options.more || briefAsk ? 'working' : 'idle',
      status_detail: null,
    });
    if (briefAsk) this.askingBrief.add(leaseId);
    else this.askingBrief.delete(leaseId);
    this.publishRun(forkId);
    return { briefAsk };
  }

  // A part of the turn's answer, from the add_part tool: its text, starting with the tags of the
  // comments and messages it replies to, and the fork's Brief, either or both. A part with only a
  // Brief keeps it with the turn's newest answer, and is refused when the turn has written none.
  addPart(
    forkId: string,
    leaseId: string,
    part: { refs?: string[] | undefined; text?: string | undefined; brief?: string | undefined },
  ) {
    const row = this.requireLease(forkId, leaseId);
    this.refuseWhileAskingBrief(leaseId);
    const text = part.text?.trim() ? part.text : undefined;
    const refs = part.refs ?? [];
    if (text === undefined) {
      if (refs.length > 0) throw new StoreError('invalid', 'refs go with a part that has text.');
      if (part.brief === undefined)
        throw new StoreError('invalid', 'A part needs text or a Brief.');
      const answerId = this.turnAnswers.get(leaseId);
      if (!answerId) {
        throw new StoreError(
          'invalid',
          'This turn has written no answer yet, so the Brief was lost: send it again with text.',
        );
      }
      this.chats.keepPartBrief(forkId, answerId, part.brief);
      return { messageId: answerId };
    }
    const tags = refs.length > 0 ? this.chats.answerPartTags(row.exploration_id, refs) : null;
    const message = this.answer(forkId, leaseId, tags ? `${tags}\n\n${text}` : text, part.brief);
    return { messageId: message.id };
  }

  // A part of the turn's answer, or the reply that ends the turn, whose tags aren't checked: at the
  // end of the fork's open answer while it stays open, or else as a new answer.
  answer(forkId: string, leaseId: string, content: string, brief?: string) {
    this.requireLease(forkId, leaseId);
    this.refuseWhileAskingBrief(leaseId);
    const at = this.now();
    const open = this.openAnswers.get(forkId);
    const { message } = this.chats.addAnswerPart(forkId, {
      content,
      brief,
      appendTo: (tipMessageId, readAtOf) => {
        const appends = appendsToOpenAnswer(open, {
          leaseId,
          tipMessageId,
          openReadAt: open && tipMessageId === open.messageId ? readAtOf(open.messageId) : null,
          at,
        });
        return appends ? open!.messageId : null;
      },
    });
    this.openAnswers.set(forkId, { messageId: message.id, leaseId, lastPartAt: at });
    this.turnAnswers.set(leaseId, message.id);
    const anchor = this.stepAnchors.get(forkId);
    this.stepAnchors.set(forkId, {
      leaseId,
      from: anchor?.leaseId === leaseId ? anchor.from : undefined,
      base: message.id,
      target: message.id,
      seenAt: this.now(),
    });
    return message;
  }

  private refuseWhileAskingBrief(leaseId: string) {
    if (this.askingBrief.has(leaseId)) {
      throw new StoreError(
        'invalid',
        'This fork is being asked for its Brief: reply with only the <brief> block, and post nothing.',
      );
    }
  }

  // The reply that ends a turn, as the turn's last part. One with no text, or "[no reply]", posts
  // nothing, though a Brief it carries is kept.
  finalAnswer(
    forkId: string,
    leaseId: string,
    content: string,
    seenUpTo: string,
    options: { briefOnly?: boolean } = {},
  ) {
    this.requireLease(forkId, leaseId);
    const tooLong = options.briefOnly ? tooLongBrief(content) : null;
    if (tooLong && !this.briefAskRetried.has(leaseId)) {
      this.briefAskRetry.set(leaseId, this.chats.briefAskTooLong(forkId, tooLong.text.length));
    }
    const answered = this.chats.keepBriefOfNoReply(forkId, content, seenUpTo, options)
      ? null
      : this.answer(forkId, leaseId, content);
    if (tooLong) this.setTooLongBrief(forkId, tooLong.text);
    return answered;
  }

  // A reply to the ask is never posted, so a Brief in it over the limit is kept here for the page:
  // cut, as the run goes to the page with every change, with the whole Brief's length.
  private setTooLongBrief(forkId: string, text: string | null) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    const shown = text === null ? null : text.slice(0, tooLongBriefShownLength);
    const length = text === null ? null : text.length;
    if (!row || (row.too_long_brief === shown && row.too_long_brief_length === length)) return;
    this.update(forkId, { too_long_brief: shown, too_long_brief_length: length });
    this.publishRun(forkId);
  }

  // Steps after an answer posted mid-turn, or after a fork made at the message, belong below it.
  private anchorStep(forkId: string, leaseId: string, reported: string) {
    let anchor = this.stepAnchors.get(forkId);
    if (!anchor || anchor.leaseId !== leaseId || (anchor.from && anchor.from !== reported)) {
      anchor = { leaseId, base: reported, target: reported, seenAt: this.now() };
    }
    anchor.from ??= reported;
    const fork = this.db.get<{ id: string; created_at: number }>(
      `SELECT id, created_at FROM forks WHERE base_message_id = ? AND id != ? AND created_at > ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      anchor.base,
      forkId,
      anchor.seenAt,
    );
    if (fork) {
      anchor.target = fork.id;
      anchor.seenAt = fork.created_at;
    }
    this.stepAnchors.set(forkId, anchor);
    return anchor.target;
  }

  addActivity(
    forkId: string,
    leaseId: string,
    input: { afterMessageId: string; kind: ActivityKind; text: string },
  ) {
    const row = this.requireLease(forkId, leaseId);
    const id = newId();
    const afterMessageId = this.anchorStep(forkId, leaseId, input.afterMessageId);
    this.db.run(
      `INSERT INTO activities (id, exploration_id, fork_id, after_message_id, attempt, kind, text,
         created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      row.exploration_id,
      forkId,
      afterMessageId,
      row.attempt,
      input.kind,
      input.text,
      this.now(),
    );
    const activity = toActivity(
      this.db.get<ActivityRow>('SELECT * FROM activities WHERE id = ?', id)!,
    );
    this.bus.publish(row.exploration_id, { type: 'activity.added', activity });
    return activity;
  }

  // What a tool step's call returned, from the runner or the terminal's hook: its secrets masked,
  // cut to its start and end. A split may have moved the step to another fork of the chat since, so
  // it is found in the lease's chat.
  recordActivityResult(forkId: string, leaseId: string, activityId: string, text: string) {
    const lease = this.requireLease(forkId, leaseId);
    const row = this.db.get<ActivityRow>(
      'SELECT * FROM activities WHERE id = ? AND exploration_id = ?',
      activityId,
      lease.exploration_id,
    );
    if (!row) throw new StoreError('not_found', `Step ${activityId} not found.`);
    if (row.kind !== 'tool') throw new StoreError('invalid', 'Only a tool call has a result.');
    if (row.result !== null) throw new StoreError('invalid', 'The step has its result already.');
    this.db.run('UPDATE activities SET result = ? WHERE id = ?', keptToolResult(text), activityId);
    const activity = toActivity(
      this.db.get<ActivityRow>('SELECT * FROM activities WHERE id = ?', activityId)!,
    );
    this.bus.publish(lease.exploration_id, { type: 'activity.updated', activity });
    return activity;
  }

  markBriefRulesSeen(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    this.briefRulesSeen.set(leaseId, this.chats.briefRulesOf(forkId));
  }

  // The fork's Brief rules, the chat's and its own, when they changed since the engine last had
  // them; null otherwise.
  briefRulesUpdate(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    const current = this.chats.briefRulesOf(forkId);
    const seen = this.briefRulesSeen.get(leaseId);
    if (seen === undefined || seen === current) return null;
    this.briefRulesSeen.set(leaseId, current);
    return briefRulesChange(current);
  }

  // The chat's messages up to this one count as heard by the fork's engine.
  markOthersSeen(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    this.update(forkId, { others_seen_rowid: this.chats.newestMessageRowid(row.exploration_id) });
  }

  // Updates another session posted into the fork since its engine last heard the chat, as one block
  // to put before its next message; null when there are none. The engine's own session never sees
  // them otherwise. Call it before `othersUpdate`, which moves what the engine has heard on, so
  // each update is told once. A new session reads them in its history instead.
  missedUpdates(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    if (row.others_seen_rowid === null) return null;
    const updates = this.chats.forkUpdatesAfter(forkId, row.others_seen_rowid);
    if (updates.length === 0) return null;
    const shown = updates.slice(-maxMissedUpdates);
    const leftOut = updates.length - shown.length;
    const readFork = (before: string | null) =>
      `read_fork (forkId ${forkId}${before ? `, before ${before}` : ''})`;
    return [
      'Updates posted in this fork since your last turn, by another session:',
      ...(leftOut > 0
        ? [
            `${leftOut} earlier update${leftOut === 1 ? ' is' : 's are'} left out: read ${leftOut === 1 ? 'it' : 'them'} with ${readFork(shown[0]!.id)}.`,
          ]
        : []),
      ...shown.map((update) =>
        update.text.length > missedUpdateLength
          ? `${update.text.slice(0, missedUpdateLength)}… read the rest with ${readFork(update.nextMessageId)}`
          : update.text,
      ),
    ].join('\n\n');
  }

  // The chat's other forks that changed since the engine last heard, as one block to put before
  // its next message; null for a separate fork or when nothing changed. A fork that never heard
  // starts listening from now. A separate fork moves on what it heard too, for `missedUpdates`.
  othersUpdate(forkId: string, leaseId: string) {
    const row = this.requireLease(forkId, leaseId);
    this.markOthersSeen(forkId, leaseId);
    if (this.chats.fork(forkId).awareness === 'separate') return null;
    if (row.others_seen_rowid === null) return null;
    const changed = this.chats
      .otherForks(forkId, row.others_seen_rowid)
      .filter((fork) => fork.newMessages > 0);
    if (changed.length === 0) return null;
    const shown = changed.slice(0, maxUpdateLines);
    return [
      "Meanwhile in this chat's other forks (read one with read_fork if it matters here):",
      ...shown.map(
        (fork) =>
          `- [${fork.forkId}] ${fork.summary}: ${fork.newMessages} new message${fork.newMessages === 1 ? '' : 's'}`,
      ),
      ...(changed.length > shown.length
        ? [`- and ${changed.length - shown.length} more, see list_forks`]
        : []),
    ].join('\n');
  }

  // The engine runs on this session now: a copy the lease asked for is made, and a new session is
  // the cut the lease asked for, or the end of it.
  recordSession(forkId: string, leaseId: string, sessionId: string) {
    const row = this.requireLease(forkId, leaseId);
    this.update(forkId, {
      session_id: sessionId,
      session_copy_from: null,
      ...(sessionId === row.session_id ? {} : { cut_at_entry_id: null }),
    });
  }

  // The session can't be resumed as the lease asked: copied from another fork, or cut. The lease
  // goes back without counting as a failed attempt, and the fork's next run starts a new session,
  // from its context.
  dropSession(forkId: string, leaseId: string, reason: string) {
    this.requireLease(forkId, leaseId);
    this.forgetLease(forkId, leaseId);
    this.update(forkId, {
      ...noLease,
      session_id: null,
      session_copy_from: null,
      cut_at_entry_id: null,
      status: 'idle',
      status_detail: null,
    });
    // Any length is taken, as a refused report would leave the fork to retry the same cut forever.
    console.info(`Fork ${forkId} starts a new session: ${reason.slice(0, 4_000)}`);
    this.publishRun(forkId);
  }

  // Kept on the message that ended a turn; a later turn ending at the same message moves it on.
  private keepSessionEntry(messageId: string, entry: SessionEntry) {
    this.db.run(
      `INSERT INTO message_session_entries (message_id, session_id, entry_id, recorded_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (message_id) DO UPDATE SET
         session_id = excluded.session_id, entry_id = excluded.entry_id,
         recorded_at = excluded.recorded_at`,
      messageId,
      entry.sessionId,
      entry.entryId,
      this.now(),
    );
  }

  // Where the engine session stood when the turn that ended at this message ended, or null for a
  // message no runner turn ended at.
  sessionEntry(messageId: string): SessionEntry | null {
    const row = this.db.get<{ session_id: string; entry_id: string }>(
      'SELECT session_id, entry_id FROM message_session_entries WHERE message_id = ?',
      messageId,
    );
    return row ? { sessionId: row.session_id, entryId: row.entry_id } : null;
  }

  // The fork's next run resumes `sessionId` from another fork's engine, which copies it first, as
  // for the new half of a split. It waits while that fork's engine runs. The fork's own engine must
  // have gone: it would report its own session over the copy. A cut asked before was of the
  // session the copy replaces.
  copySessionFrom(forkId: string, fromForkId: string, sessionId: string) {
    const fork = this.chats.requireWritableFork(forkId);
    const source = this.db.get<{ exploration_id: string }>(
      'SELECT exploration_id FROM forks WHERE id = ?',
      fromForkId,
    );
    if (fromForkId === forkId || source?.exploration_id !== fork.exploration_id) {
      throw new StoreError(
        'invalid',
        'A session is copied only from another fork of the same chat.',
      );
    }
    if (this.liveLease(forkId)) {
      throw new StoreError('invalid', "The fork's engine is running: close it before the copy.");
    }
    this.ensureRow(forkId, fork.exploration_id);
    this.update(forkId, {
      session_id: sessionId,
      session_copy_from: fromForkId,
      cut_at_entry_id: null,
    });
    this.publishRun(forkId);
  }

  // The fork's next run cuts its session where the turn that ended at this message ended, into a
  // new session, as for the half of a split that keeps the fork. A running engine would go on with
  // the whole session, so the fork's container must have gone first.
  cutSessionAt(forkId: string, messageId: string) {
    this.chats.requireWritableFork(forkId);
    const message = this.db.get<{ fork_id: string }>(
      'SELECT fork_id FROM messages WHERE id = ?',
      messageId,
    );
    if (message?.fork_id !== forkId) {
      throw new StoreError('invalid', `Message ${messageId} is not a message of this fork.`);
    }
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row?.session_id) throw new StoreError('invalid', 'This fork has no session to cut.');
    const entry = this.sessionEntry(messageId);
    if (!entry) {
      throw new StoreError('invalid', "No turn of the fork's engine ended at that message.");
    }
    if (entry.sessionId !== row.session_id) {
      throw new StoreError(
        'invalid',
        "That message ended a turn of an earlier session, not the fork's current one.",
      );
    }
    if (this.liveLease(forkId)) {
      throw new StoreError('invalid', "The fork's engine is running: close it before the cut.");
    }
    this.update(forkId, { cut_at_entry_id: entry.entryId });
    this.publishRun(forkId);
  }

  // The fork's next run starts a new session from its context, as the fork that keeps the start of
  // a split must when its session can't be cut. Its own engine must have gone: it would report the
  // session back.
  clearSession(forkId: string) {
    this.chats.requireWritableFork(forkId);
    if (this.liveLease(forkId)) {
      throw new StoreError('invalid', "The fork's engine is running: close it first.");
    }
    this.update(forkId, { session_id: null, session_copy_from: null, cut_at_entry_id: null });
    this.publishRun(forkId);
  }

  // A split's sessions, in its transaction. The new fork resumes a copy of the session, which
  // remembers its messages; the fork that keeps the start is cut where it ends now, and starts a
  // new session from its context when it can't be, so it never remembers the moved messages. True
  // when the cut is set.
  splitSession({ forkId, newForkId, lastKeptId }: SplitSession) {
    const sessionId = this.db.get<{ session_id: string | null }>(
      'SELECT session_id FROM fork_runs WHERE fork_id = ?',
      forkId,
    )?.session_id;
    if (!sessionId) return false;
    if (this.lastCapabilities()?.capabilities.sessionOperations?.available) {
      this.copySessionFrom(newForkId, forkId, sessionId);
      try {
        this.cutSessionAt(forkId, lastKeptId);
        return true;
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        console.info(`Fork ${forkId} starts a new session after its split: ${error.message}`);
      }
    }
    this.clearSession(forkId);
    return false;
  }

  // Whether an engine holds the fork now, a runner's or a terminal session's.
  holdsLease(forkId: string) {
    return this.liveLease(forkId) !== null;
  }

  // The writer writes the fork's Brief as of `pointId`, in a runner's short completion. It is kept
  // only while the fork's Brief is as it was: `briefSince`, its `updatedAt`, or null for none. A
  // later call for the fork replaces an earlier one.
  queueBriefWrite(forkId: string, pointId: string, briefSince: number | null) {
    this.briefWrites.set(forkId, { pointId, briefSince, takenAt: null });
    this.publishRun(forkId);
  }

  // The Briefs to write that no runner took yet, taken by the caller. One a runner took and never
  // sent back, as when it died, is handed out again once a write would have ended. One whose fork
  // is gone, or whose point left the fork's path since, is dropped.
  takeBriefWrites(): BriefWrite[] {
    return [...this.briefWrites].flatMap(([forkId, write]) => {
      if (write.takenAt !== null && this.now() - write.takenAt < briefWriteWaitMs) return [];
      if (!this.onPath(forkId, write.pointId)) {
        this.briefWrites.delete(forkId);
        return [];
      }
      write.takenAt = this.now();
      return [{ forkId, ...briefToWrite(this.chats, forkId, write.pointId) }];
    });
  }

  // False too for a fork that is gone, as with its chat purged.
  private onPath(forkId: string, messageId: string) {
    try {
      return this.chats.readFork(forkId).messages.some((message) => message.id === messageId);
    } catch (error) {
      if (error instanceof StoreError) return false;
      throw error;
    }
  }

  // The writer's reply for the fork, or null when it failed.
  briefWritten(forkId: string, pointId: string, reply: string | null) {
    const write = this.briefWrites.get(forkId);
    if (write?.pointId !== pointId) return;
    this.briefWrites.delete(forkId);
    const text = reply === null ? null : writtenBriefText(reply);
    if (text === null) {
      console.warn(`No Brief was written for fork ${forkId} as of ${pointId}.`);
      return;
    }
    this.chats.keepWrittenBrief(forkId, pointId, text, write.briefSince);
  }

  // The runner copied the workspace the lease asked for, or failed to with `error`, in which case
  // the fork starts with an empty one. Either way its notices say so, and the fork it was copied
  // from may take turns again. `pending`: whether the fork has anything to answer, or the runner
  // lets it go.
  workspaceCopied(forkId: string, leaseId: string, error: string | null) {
    const row = this.requireLease(forkId, leaseId);
    const from = row.workspace_copy_from;
    if (from === null) return { pending: this.hasWork(forkId) };
    this.update(forkId, { workspace_copy_from: null });
    this.chats.addNotice(forkId, workspaceCopyNotice(forkId, from, error));
    if (error !== null) {
      console.warn(`The workspace of fork ${from} wasn't copied to fork ${forkId}: ${error}`);
    }
    this.publishRun(forkId);
    this.publishRun(from);
    return { pending: this.hasWork(forkId) };
  }

  // Measured by the runner after a turn of a coding fork, for the split's confirmation.
  recordWorkspaceSize(forkId: string, leaseId: string, bytes: number) {
    this.requireLease(forkId, leaseId);
    this.update(forkId, { workspace_size_bytes: bytes, workspace_measured_at: this.now() });
    this.publishRun(forkId);
  }

  recordUsage(forkId: string, leaseId: string, usage: RunUsage) {
    this.requireLease(forkId, leaseId);
    // A request that only read the cache keeps the lifetime its entries were written with.
    this.lastRequests.set(forkId, {
      at: this.now(),
      cacheLifetimeMs:
        usage.cacheLifetimeMs ?? this.lastRequests.get(forkId)?.cacheLifetimeMs ?? null,
    });
    this.update(forkId, {
      model: usage.model,
      context_tokens: usage.contextTokens,
      context_window: usage.contextWindow,
    });
    this.publishRun(forkId);
  }

  waitForMemory(forkId: string, leaseId: string, reason: string) {
    this.requireLease(forkId, leaseId);
    this.update(forkId, { status: 'waiting_memory', status_detail: reason });
    this.publishRun(forkId);
  }

  waitForUsageLimit(forkId: string, leaseId: string, until: string) {
    this.requireLease(forkId, leaseId);
    this.update(forkId, { status: 'waiting_limit', status_detail: until });
    this.publishRun(forkId);
  }

  // The runner let the fork go between turns, as when its process went idle, or before its engine
  // started. A turn that ended cleared `cut_off` already; one that never started leaves it, so the
  // next claim still tells the engine.
  release(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
    this.forgetLease(forkId, leaseId);
    this.update(forkId, { ...noLease, status: 'idle', status_detail: null });
    this.publishRun(forkId);
  }

  private forgetLease(forkId: string, leaseId: string) {
    this.briefAsksTaken.delete(forkId);
    this.askingBrief.delete(leaseId);
    this.briefRulesSeen.delete(leaseId);
    this.briefAskRetry.delete(leaseId);
    this.briefAskRetried.delete(leaseId);
    this.turnAnswers.delete(leaseId);
  }

  // The run died before answering. The fork is claimable again, until it has failed too often.
  fail(forkId: string, leaseId: string, reason: string) {
    const row = this.requireLease(forkId, leaseId);
    this.forgetLease(forkId, leaseId);
    const failedAttempts = row.failed_attempts + 1;
    this.interrupt(row);
    this.update(forkId, {
      ...noLease,
      failed_attempts: failedAttempts,
      cut_off: this.hasUnanswered(forkId) ? 1 : 0,
      status: failedAttempts >= maxFailedAttempts ? 'failed' : 'idle',
      status_detail: failedAttempts >= maxFailedAttempts ? reason : null,
    });
    this.publishRun(forkId);
  }

  // A coding fork works in its own container with its own credentials, which a terminal session
  // on the host has neither of, so it stays with the runner.
  handToTerminal(forkId: string) {
    const fork = this.chats.requireWritableFork(forkId);
    if (fork.parent_fork_id === null) {
      throw new StoreError('invalid', 'The terminal session answers the main fork already.');
    }
    if (fork.coding === 1) {
      throw new StoreError('invalid', 'A coding fork needs the runner, which runs its container.');
    }
    const attachment = this.chats.attachment(fork.exploration_id);
    if (!attachment?.live) {
      throw new StoreError('detached', 'No terminal session is attached to this chat.');
    }
    if (this.runnerOnline()) {
      throw new StoreError('invalid', 'The runner is online, so it answers this fork.');
    }
    if (!this.awaitsAnswer(forkId)) {
      throw new StoreError('invalid', 'This fork has nothing to answer.');
    }
    this.handedToTerminal.set(forkId, attachment.shimId);
    return fork.exploration_id;
  }

  retry(forkId: string) {
    const fork = this.chats.requireWritableFork(forkId);
    this.ensureRow(forkId, fork.exploration_id);
    this.update(forkId, { failed_attempts: 0, status: 'idle', status_detail: null });
    this.publishRun(forkId);
  }

  // Notes saved without a topic in chats no terminal session answers, for the runner to name.
  notesNeedingTopic() {
    return this.db
      .all<{ id: string; exploration_id: string; description: string }>(
        `SELECT notes.id, notes.exploration_id, notes.description FROM notes
         JOIN explorations ON explorations.id = notes.exploration_id
         WHERE notes.topic IS NULL
           AND explorations.deleted_at IS NULL
         ORDER BY notes.created_at, notes.rowid`,
      )
      .filter((row) => !this.chats.attachment(row.exploration_id)?.live)
      .map((row) => ({ noteId: row.id, description: row.description }));
  }

  // A topic the runner wrote, kept only if the note still has none.
  setNoteTopic(noteId: string, topic: string) {
    const note = this.chats.note(noteId);
    if (note.topic !== null) return note;
    return this.chats.updateNote(noteId, { topic });
  }

  // The job a tools token belongs to, while its lease lasts.
  jobForToolsToken(token: string): Job | null {
    const row = this.db.get<ForkRunRow>(
      'SELECT * FROM fork_runs WHERE tools_token = ? AND lease_id IS NOT NULL',
      token,
    );
    return row
      ? { forkId: row.fork_id, explorationId: row.exploration_id, leaseId: row.lease_id! }
      : null;
  }

  // An attached terminal session is a runner for its chat's main fork and the forks the user
  // handed to it: it claims them, holds them while it heartbeats, and lets one go once it answered.
  claimForShim(explorationId: string, shimId: string) {
    for (const fork of this.claimable(shimId)) {
      if (fork.explorationId === explorationId)
        this.claim(fork.forkId, shimRunnerId(shimId), shimId);
    }
    return this.db
      .all<ForkRunRow>(
        'SELECT * FROM fork_runs WHERE exploration_id = ? AND runner_id = ? AND lease_id IS NOT NULL',
        explorationId,
        shimRunnerId(shimId),
      )
      .map((row) => {
        // Taking the input delivers the fork's queued submissions as its messages. A new message
        // ends the work after the session's answer: its steps go under that message now.
        if (this.pendingInput(row.fork_id, row.lease_id!).length > 0) {
          this.followUps.delete(row.fork_id);
        }
        return row.fork_id;
      });
  }

  // What an attached session did while answering a fork it holds. After it answered, its steps
  // go under the answer until it waits for feedback again.
  addShimActivity(
    forkId: string,
    shimId: string,
    input: { afterMessageId?: string; kind: ActivityKind; text: string; result?: string | null },
  ) {
    const row = this.db.get<ForkRunRow>(
      'SELECT * FROM fork_runs WHERE fork_id = ? AND runner_id = ? AND lease_id IS NOT NULL',
      forkId,
      shimRunnerId(shimId),
    );
    if (!row) return null;
    const followUp = this.followUps.get(forkId);
    const afterMessageId = input.afterMessageId ?? followUp?.answerId;
    if (!afterMessageId) return null;
    if (followUp && input.afterMessageId === undefined) followUp.lastStepAt = this.now();
    const { result, ...step } = input;
    const activity = this.addActivity(forkId, row.lease_id!, { ...step, afterMessageId });
    // The hook reports a tool call once it returned, so its result comes with its step.
    if (typeof result !== 'string' || step.kind !== 'tool') return activity;
    return this.recordActivityResult(forkId, row.lease_id!, activity.id, result);
  }

  // The forks a session answered and still works on, without new messages from the user.
  shimFollowUps(explorationId: string, shimId: string) {
    return this.db
      .all<ForkRunRow>(
        'SELECT * FROM fork_runs WHERE exploration_id = ? AND runner_id = ? AND lease_id IS NOT NULL',
        explorationId,
        shimRunnerId(shimId),
      )
      .map((row) => row.fork_id)
      .filter((forkId) => this.followUps.has(forkId));
  }

  renewShimLeases(shimId: string) {
    this.db.run(
      'UPDATE fork_runs SET lease_expires_at = ? WHERE runner_id = ? AND lease_id IS NOT NULL',
      this.now() + leaseMs,
      shimRunnerId(shimId),
    );
  }

  // The session answered the fork up to `upToMessageId` with `answerId`. It keeps the fork until
  // it waits for feedback again, as the work it does meanwhile belongs to that answer.
  finishShimTurn(forkId: string, shimId: string, upToMessageId: string, answerId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row?.lease_id || row.runner_id !== shimRunnerId(shimId)) return;
    this.update(forkId, {
      input_cursor: upToMessageId,
      failed_attempts: 0,
      cut_off: 0,
      status: 'working',
    });
    this.followUps.set(forkId, { answerId, lastStepAt: this.now() });
    this.publishRun(forkId);
  }

  // The session waits for feedback again, or is gone: the forks it answered are free.
  releaseShimFollowUps(shimId: string) {
    for (const row of this.answeredShimRows(shimRunnerId(shimId)))
      this.releaseFollowUp(row.fork_id);
  }

  // The session detached: every fork it holds is free at once, answered or not, so the runner
  // takes the main fork's waiting messages without waiting for the session's lease to run out,
  // and without counting the session's going as a failed attempt.
  releaseShimLeases(shimId: string) {
    const held = this.db.all<ForkRunRow>(
      'SELECT * FROM fork_runs WHERE runner_id = ? AND lease_id IS NOT NULL',
      shimRunnerId(shimId),
    );
    for (const row of held) {
      this.followUps.delete(row.fork_id);
      // A turn the session left unanswered ended there, as a lease running out would mark it.
      if (this.hasUnanswered(row.fork_id)) this.interrupt(row);
      this.update(row.fork_id, { ...noLease, cut_off: 0, status: 'idle', status_detail: null });
      this.publishRun(row.fork_id);
    }
  }

  // Answered forks of sessions that died, whose leases ran out, that made no step for long, or
  // that the daemon lost track of in a restart.
  releaseStaleFollowUps() {
    for (const row of this.answeredShimRows()) {
      const followUp = this.followUps.get(row.fork_id);
      const expired = (row.lease_expires_at ?? 0) <= this.now();
      if (!followUp || expired || this.now() - followUp.lastStepAt >= followUpIdleMs) {
        this.releaseFollowUp(row.fork_id);
      }
    }
  }

  // Forks a terminal session holds with nothing left to answer.
  private answeredShimRows(runnerId?: string) {
    return this.db.all<ForkRunRow>(
      `SELECT fork_runs.* FROM fork_runs
       JOIN forks ON forks.id = fork_runs.fork_id
       WHERE fork_runs.lease_id IS NOT NULL AND fork_runs.runner_id LIKE 'shim:%'
         AND (? IS NULL OR fork_runs.runner_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM messages
           WHERE messages.fork_id = forks.id AND messages.role = 'user'
             AND messages.rowid > ${unansweredAfter}
         )
         AND NOT EXISTS (SELECT 1 FROM submissions WHERE fork_id = forks.id AND status = 'queued')`,
      runnerId ?? null,
      runnerId ?? null,
    );
  }

  private releaseFollowUp(forkId: string) {
    this.followUps.delete(forkId);
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row || !isShimRunnerId(row.runner_id)) return;
    this.update(forkId, { ...noLease, cut_off: 0, status: 'idle', status_detail: null });
    this.publishRun(forkId);
  }

  private answerable(forkId: string, explorationId: string, attachedShimId?: string) {
    const attachment = this.chats.attachment(explorationId);
    try {
      const fork = this.chats.requireWritableFork(forkId);
      if (!attachment?.live) return true;
      const forSession =
        fork.parent_fork_id === null || this.handedToTerminal.get(forkId) === attachment.shimId;
      return attachment.shimId === attachedShimId ? forSession : !forSession;
    } catch (error) {
      if (error instanceof StoreError) return false;
      throw error;
    }
  }

  // A held fork is being answered already.
  private awaitsAnswer(forkId: string) {
    const free = this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM forks LEFT JOIN fork_runs ON fork_runs.fork_id = forks.id
       WHERE forks.id = ? AND (fork_runs.lease_id IS NULL OR fork_runs.lease_expires_at <= ?)`,
      forkId,
      this.now(),
    );
    if (!free) return false;
    const queued = this.db.get<{ found: number }>(
      "SELECT 1 AS found FROM submissions WHERE fork_id = ? AND status = 'queued'",
      forkId,
    );
    return queued !== undefined || this.hasUnanswered(forkId);
  }

  private hasUnanswered(forkId: string) {
    return (
      this.db.get<{ found: number }>(
        `SELECT 1 AS found FROM messages JOIN forks ON forks.id = messages.fork_id
         LEFT JOIN fork_runs ON fork_runs.fork_id = forks.id
         WHERE forks.id = ? AND messages.role = 'user' AND messages.rowid > ${unansweredAfter}`,
        forkId,
      ) !== undefined
    );
  }

  private interrupt(row: ForkRunRow) {
    const marked = this.db.run(
      'UPDATE activities SET interrupted = 1 WHERE fork_id = ? AND attempt = ? AND interrupted = 0',
      row.fork_id,
      row.attempt,
    );
    if (Number(marked.changes) > 0) {
      this.bus.publish(row.exploration_id, {
        type: 'activities.interrupted',
        forkId: row.fork_id,
        attempt: row.attempt,
      });
    }
  }

  // For a call that changes nothing of the run, but only its lease holder may make.
  checkLease(forkId: string, leaseId: string) {
    this.requireLease(forkId, leaseId);
  }

  private requireLease(forkId: string, leaseId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (!row || row.lease_id !== leaseId) {
      throw new StoreError('stale_lease', `The lease on fork ${forkId} is no longer yours.`);
    }
    return row;
  }

  private ensureRow(forkId: string, explorationId: string) {
    this.db.run(
      `INSERT INTO fork_runs (fork_id, exploration_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (fork_id) DO NOTHING`,
      forkId,
      explorationId,
      this.now(),
    );
    return this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId)!;
  }

  private update(forkId: string, changes: Partial<Omit<ForkRunRow, 'fork_id' | 'updated_at'>>) {
    const columns = Object.keys(changes);
    this.db.run(
      `UPDATE fork_runs SET ${columns.map((column) => `${column} = ?`).join(', ')}, updated_at = ?
       WHERE fork_id = ?`,
      ...columns.map((column) => changes[column as keyof typeof changes] ?? null),
      this.now(),
      forkId,
    );
  }

  private publishRun(forkId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (row)
      this.bus.publish(row.exploration_id, { type: 'fork-run.updated', run: this.runOf(row) });
  }

  // The background tasks running in a chat's forks, with the fork each runs in.
  backgroundTasksIn(explorationId: string) {
    return this.db
      .all<ForkRunRow>('SELECT * FROM fork_runs WHERE exploration_id = ?', explorationId)
      .flatMap((row) =>
        this.backgroundTasksOf(row).map((task) => ({ ...task, forkId: row.fork_id })),
      );
  }

  private runOf(row: ForkRunRow): ForkRun {
    return withFactoryRun(
      { ...toForkRun(row), backgroundTasks: this.backgroundTasksOf(row) },
      this.factory.activeRun(row.fork_id),
    );
  }

  private publishForkRun(forkId: string) {
    const row = this.db.get<ForkRunRow>('SELECT * FROM fork_runs WHERE fork_id = ?', forkId);
    if (row)
      this.bus.publish(row.exploration_id, { type: 'fork-run.updated', run: this.runOf(row) });
  }

  private backgroundTasksOf(row: ForkRunRow) {
    const reported = this.backgroundTasks.get(row.fork_id);
    return reported && reported.leaseId === row.lease_id ? reported.tasks : [];
  }

  // The engine's background tasks still running, all of them, oldest first, each time the set
  // changes. The run's row is touched, so a page that catches up from the change log gets them.
  setBackgroundTasks(forkId: string, leaseId: string, tasks: BackgroundTask[]) {
    this.requireLease(forkId, leaseId);
    const kept = tasks
      .map((task) => ({ ...task, command: task.command.slice(0, backgroundTaskCommandLength) }))
      .sort((first, second) => first.startedAt - second.startedAt);
    this.backgroundTasks.set(forkId, { leaseId, tasks: kept });
    this.db.run('UPDATE fork_runs SET updated_at = ? WHERE fork_id = ?', this.now(), forkId);
    this.publishRun(forkId);
    return kept;
  }
}
