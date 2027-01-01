import { randomUUID } from 'node:crypto';
import type { ClaudeModel } from '@chat-explorer/shared/models.js';
import { RunnerClient, RunnerReplacedError, StaleLeaseError } from './client.js';
import type { Engine, EngineEvent, EngineRun, EngineRunSpec, TurnAnswer } from './engine.js';
import {
  noReply,
  type Lease,
  type PendingMessage,
  type RunInput,
} from '@chat-explorer/shared/protocol.js';
import { prefixedIdPattern } from '@chat-explorer/shared/ids.js';
import type { DiskGuard } from './disk-guard.js';
import { copyWorkspace } from './workspace-copy.js';
import type { MemoryGate } from './memory-gate.js';
import type { RunnerConfig } from './runner-config.js';
import { checkedAccess, checkedCopySource, checkedRunSpec, RunRefusedError } from './run-spec.js';
import type { FactoryLease, FactoryRun } from '@chat-explorer/shared/factory.js';
import { keptToolResult } from '@chat-explorer/shared/tool-result.js';
import {
  defaultFactoryTimings,
  FactoryWorker,
  type FactoryTimings,
} from './factory/factory-worker.js';
import type { ReviewGate } from './factory/review-gate.js';

export interface RunnerTimings {
  heartbeatMs: number;
  // A fork whose engine has nothing to do for this long lets its process go.
  idleCloseMs: number;
  // A turn that reports nothing for this long is stuck and fails.
  stuckMs: number;
  claimWaitMs: number;
  inputWaitMs: number;
  retryMs: number;
  // How often a coding fork's disk use is measured while it runs.
  diskCheckMs: number;
  // After a turn ends with messages sent mid-turn, how long to wait for the turn that answers
  // them to show a sign of life, before taking them as answered within the turn that just ended.
  followUpMs: number;
  // How long to wait for the session file to show a turn's last answer, between five looks.
  sessionEntryWaitMs: number;
}

export interface RunnerOptions {
  client: RunnerClient;
  engine: Engine;
  config: RunnerConfig;
  // Where the engine reaches the job tools.
  toolsUrl: string;
  maxParallel: number;
  // Measures coding forks' disk use; none in tests that don't need it.
  diskGuard?: DiskGuard;
  // Where a coding fork's workspace is; none where coding is off.
  workspaceOf?: (fork: { forkId: string; explorationId: string }) => string;
  // Keeps coding containers within Docker's memory; none in tests that don't need it.
  memoryGate?: MemoryGate;
  timings?: Partial<RunnerTimings>;
  onError?: (error: unknown) => void;
  // The backend refused this runner because another one works for it now.
  onReplaced?: (reason: string) => void;
  // Factory runs, for an engine that runs phases: where a run's phases see the workspace.
  factory?: {
    workspaceOf: (run: FactoryRun) => string;
    timings?: Partial<FactoryTimings>;
    // The wall clock a phase's sleep watch reads; tests move it to stand for a sleep.
    now?: () => number;
  };
  // Answers post_review_gate; none without the review credential in the runner's config.
  reviewGate?: ReviewGate;
}

const defaultTimings: RunnerTimings = {
  heartbeatMs: 20_000,
  idleCloseMs: 5 * 60_000,
  stuckMs: 10 * 60_000,
  claimWaitMs: 30_000,
  inputWaitMs: 30_000,
  retryMs: 5_000,
  diskCheckMs: 60_000,
  followUpMs: 20_000,
  sessionEntryWaitMs: 200,
};

// Said to Claude when the attempt before died mid-turn, with the messages it had not answered.
export const cutOffNotice =
  'Your last turn was cut off before it finished, for example by a restart. Check git status and your work, then carry on.';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const stuckReason = 'The answer stopped making progress.';

// Rejects once the signal fires, so an await raced against it ends when its run is stopped.
const aborted = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(new Error('Stopped.'));
    else signal.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true });
  });

const maxTopicLength = 60;

export const noteTopicPrompt = (description: string) =>
  `Write a topic for this note: a short title under ${maxTopicLength} characters, in the language of the note. Reply with the title only.\n\n<note>\n${description}\n</note>`;

const shortTopic = (topic: string) => {
  const line = topic
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > maxTopicLength ? `${line.slice(0, maxTopicLength - 1)}…` : line;
};

// The agent loop: claims forks that need an answer, up to a limit, and keeps one live engine per
// fork until it has been idle for a while. When every slot is taken, a fork that needs an answer
// takes the slot of the fork idle longest, so idle containers never keep work waiting.
export class Runner {
  private readonly workers = new Map<string, { worker: ForkWorker; done: Promise<void> }>();
  // Factory runs take slots like forks: each runs one phase container at a time.
  private readonly factoryWorkers = new Map<
    string,
    { worker: FactoryWorker; done: Promise<void> }
  >();
  private readonly abort = new AbortController();
  private readonly timings: RunnerTimings;
  // Wake the claim loops when a slot frees or a fork goes idle.
  private wakers: (() => void)[] = [];
  private stopped = false;
  private claiming: Promise<void> = Promise.resolve();
  private claimingFactory: Promise<void> = Promise.resolve();

  constructor(private readonly options: RunnerOptions) {
    this.timings = { ...defaultTimings, ...options.timings };
  }

  start() {
    this.claiming = this.claimLoop();
    void this.noteTopicLoop();
    void this.briefWriteLoop();
    if (this.options.factory && this.options.engine.startPhase) {
      this.claimingFactory = this.factoryLoop();
    }
    if (this.options.reviewGate) void this.gateLoop(this.options.reviewGate);
  }

  async stop() {
    this.stopped = true;
    this.abort.abort();
    this.wake();
    // A factory run in progress is left as it is: the next runner resumes its phase.
    for (const { worker } of this.factoryWorkers.values()) worker.close();
    await Promise.all([
      ...[...this.workers.values()].map(({ worker }) => worker.close()),
      ...[...this.factoryWorkers.values()].map(({ done }) => done),
    ]);
    // A fork claimed while an idle one closed for it is given back before the process exits.
    await this.claiming;
    await this.claimingFactory;
  }

  // For a stop that took too long: every engine ends at once, without waiting for reports.
  forceStop() {
    this.stopped = true;
    this.abort.abort();
    for (const { worker } of this.workers.values()) worker.kill();
    for (const { worker } of this.factoryWorkers.values()) worker.close();
  }

  private get busySlots() {
    return this.workers.size + this.factoryWorkers.size;
  }

  private waitForWake() {
    return new Promise<void>((resolve) => this.wakers.push(resolve));
  }

  // Claims factory runs while a slot is free, taking the slot of the fork idle longest when none
  // is, as forks do.
  private async factoryLoop() {
    const { client, maxParallel } = this.options;
    while (!this.stopped) {
      if (this.busySlots >= maxParallel && !this.longestIdle()) {
        await this.waitForWake();
        continue;
      }
      try {
        const lease = await client.claimFactoryRun(this.timings.claimWaitMs, this.abort.signal);
        if (!lease || this.stopped) continue;
        const room = this.busySlots < maxParallel || (await this.freeIdleSlot());
        if (!room || this.stopped) {
          await client
            .releaseFactoryRun(lease.run.id, lease.leaseId)
            .catch((error: unknown) => this.options.onError?.(error));
          continue;
        }
        this.startFactoryWorker(lease);
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof RunnerReplacedError) return this.options.onReplaced?.(error.message);
        this.options.onError?.(error);
        await sleep(this.timings.retryMs);
      }
    }
  }

  private startFactoryWorker(lease: FactoryLease) {
    const factory = this.options.factory!;
    const worker = new FactoryWorker(lease, {
      client: this.options.client,
      engine: this.options.engine,
      config: this.options.config,
      workspaceOf: factory.workspaceOf,
      memoryGate: this.options.memoryGate,
      timings: {
        ...defaultFactoryTimings,
        heartbeatMs: this.timings.heartbeatMs,
        ...factory.timings,
      },
      onError: this.options.onError,
      onReplaced: this.options.onReplaced,
      now: factory.now,
    });
    const done = worker.drive().finally(() => {
      this.factoryWorkers.delete(lease.run.id);
      this.wake();
    });
    this.factoryWorkers.set(lease.run.id, { worker, done });
  }

  // Answers the forks' post_review_gate, one at a time, on this machine.
  private async gateLoop(gate: ReviewGate) {
    const { client } = this.options;
    while (!this.stopped) {
      try {
        const request = await client.claimGate(this.timings.claimWaitMs, this.abort.signal);
        if (!request || this.stopped) continue;
        const verdict = await gate.check(request).catch((error: unknown) => ({
          posted: false as const,
          reason: error instanceof Error ? error.message : String(error),
        }));
        await client.gateVerdict(request.id, verdict);
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof RunnerReplacedError) return this.options.onReplaced?.(error.message);
        this.options.onError?.(error);
        await sleep(this.timings.retryMs);
      }
    }
  }

  get activeForks() {
    return [...this.workers.keys()];
  }

  private async claimLoop() {
    const { client, maxParallel } = this.options;
    while (!this.stopped) {
      if (this.busySlots >= maxParallel && !this.longestIdle()) {
        await this.waitForWake();
        continue;
      }
      try {
        const lease = await client.claim(this.timings.claimWaitMs, this.abort.signal);
        if (!lease || this.stopped) continue;
        const room = this.busySlots < maxParallel || (await this.freeIdleSlot());
        // Without room, the idle fork got a message meanwhile; and a runner that stopped while an
        // idle fork closed starts nothing more. Either way the claimed fork goes back unanswered.
        if (!room || this.stopped) {
          await client.release(lease).catch((error: unknown) => this.options.onError?.(error));
          continue;
        }
        this.startWorker(lease);
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof RunnerReplacedError) return this.options.onReplaced?.(error.message);
        this.options.onError?.(error);
        await sleep(this.timings.retryMs);
      }
    }
  }

  // Notes saved without a topic get one from a short completion. One that fails is not retried
  // until the runner restarts, so a broken note cannot loop.
  private async noteTopicLoop() {
    const { client, engine } = this.options;
    const failed = new Set<string>();
    while (!this.stopped) {
      try {
        const notes = await client.noteTopics(this.timings.claimWaitMs, this.abort.signal);
        const todo = notes.filter((note) => !failed.has(note.noteId));
        if (todo.length === 0 && notes.length > 0) await sleep(this.timings.claimWaitMs);
        for (const note of todo) {
          try {
            await engine.ready?.();
            const topic = await engine.complete(noteTopicPrompt(note.description));
            await client.setNoteTopic(note.noteId, shortTopic(topic));
          } catch (error) {
            failed.add(note.noteId);
            this.options.onError?.(error);
          }
        }
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof RunnerReplacedError) return this.options.onReplaced?.(error.message);
        this.options.onError?.(error);
        await sleep(this.timings.retryMs);
      }
    }
  }

  // Briefs the daemon wants written apart from a fork's run, as for the fork a split took messages
  // from. A write that fails is reported as null, and the fork then writes its own with its next
  // reply.
  private async briefWriteLoop() {
    const { client, engine } = this.options;
    while (!this.stopped) {
      try {
        const writes = await client.briefWrites(this.timings.claimWaitMs, this.abort.signal);
        for (const { forkId, pointId, prompt, model } of writes) {
          let text: string | null = null;
          try {
            await engine.ready?.();
            text = await engine.complete(prompt, { model });
          } catch (error) {
            this.options.onError?.(error);
          }
          await client.briefWritten(forkId, pointId, text);
        }
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof RunnerReplacedError) return this.options.onReplaced?.(error.message);
        this.options.onError?.(error);
        await sleep(this.timings.retryMs);
      }
    }
  }

  private wake() {
    const wakers = this.wakers;
    this.wakers = [];
    for (const wakeOne of wakers) wakeOne();
  }

  private longestIdle() {
    let longest: { worker: ForkWorker; done: Promise<void>; idleSince: number } | null = null;
    for (const entry of this.workers.values()) {
      const idleSince = entry.worker.idleSince();
      if (idleSince !== null && (!longest || idleSince < longest.idleSince)) {
        longest = { ...entry, idleSince };
      }
    }
    return longest;
  }

  // Closes the fork idle longest and waits until its slot is free; false when none is idle now.
  private async freeIdleSlot() {
    const idle = this.longestIdle();
    if (!idle) return false;
    await idle.worker.close();
    await idle.done;
    return true;
  }

  private startWorker(lease: Lease) {
    const worker = new ForkWorker(lease, this.options, this.timings, () => this.wake());
    const done = worker.run().finally(() => {
      this.workers.delete(lease.forkId);
      this.wake();
    });
    this.workers.set(lease.forkId, { worker, done });
  }
}

// One fork's live engine: hands it the fork's messages, and reports what it does.
class ForkWorker {
  private engineRun: EngineRun | null = null;
  private readonly abort = new AbortController();
  private heartbeat: NodeJS.Timeout | null = null;
  private history: string | null = null;
  private recordedSessionId: string | null;
  private newestSentId: string | null = null;
  // The newest message sent before the open turn showed any sign of life: the turn that ends next
  // answers up to it. Messages sent later may be answered by a turn that follows.
  private coveredId: string | null = null;
  private turnActive = false;
  private followUpTimer: NodeJS.Timeout | null = null;
  private cutOffNotice = false;
  private turnOpen = false;
  private lastEventAt = Date.now();
  private idleSinceAt = Date.now();
  // Text Claude wrote before a tool call is activity; text after the last one is the answer.
  private pendingText: string[] = [];
  // By the engine's id of a tool call whose result hasn't come yet, the step the daemon made of it.
  private readonly stepsAwaitingResult = new Map<string, string>();
  private contextWindow: number | null = null;
  // The engine's background tasks still running, by id. They outlive the turn that started them,
  // so while any runs the fork is neither idle nor stuck, and its container stays.
  private readonly runningTasks = new Map<string, { command: string; startedAt: number }>();
  private lastUsage: {
    model: string;
    contextTokens: number;
    cacheLifetimeMs: number | null;
  } | null = null;
  private reports: Promise<unknown> = Promise.resolve();
  private finished = false;
  private closing = false;
  private stopping = false;
  private coding = false;
  private workspaceReadOnly = false;
  private model: ClaudeModel | null = null;
  private credentials = '';
  private diskChecks: NodeJS.Timeout | undefined;
  private diskWarned = false;
  private hosts = '';
  private exited: Promise<void> = Promise.resolve();
  private releaseMemory: (() => void) | null = null;
  private restartAfterTurn = false;
  // After a turn that left the fork's Brief out of date, the engine is asked for it at once, on the
  // same session. Messages that come meanwhile wait until that ask's turn ends.
  private askingBrief = false;
  private askEnded: Promise<void> = Promise.resolve();
  private endAsk = () => {};
  private turnEnded = () => {};
  // The run cuts its session at an entry. Until the engine starts the cut session, a failure means
  // the cut can't be made: the fork starts a new session instead of failing.
  private cutting = false;
  // The turn's last answer as the stream showed it, which the turn's session entry must end.
  private turnAnswer: TurnAnswer | null = null;
  private sessionStarted = false;
  private spec: EngineRunSpec | null = null;

  constructor(
    private readonly lease: Lease,
    private readonly options: RunnerOptions,
    private readonly timings: RunnerTimings,
    private readonly onIdle: () => void = () => {},
  ) {
    this.recordedSessionId = lease.sessionId;
    this.cutOffNotice = lease.cutOff;
  }

  // A new session that starts from a Brief nobody has written yet gets it written first, by a
  // completion, and then the context again. A Brief that fails to be written is sent as null, and
  // the daemon then makes the context without it, so this asks at most twice.
  private async contextWithBrief(resume: boolean) {
    const { client, engine } = this.options;
    let context = await client.context(this.lease, resume);
    for (let attempt = 0; context.writeBrief && attempt < 2; attempt += 1) {
      const { pointId, prompt, model } = context.writeBrief;
      let text: string | null = null;
      try {
        await engine.ready?.();
        text = await engine.complete(prompt, { model });
      } catch (error) {
        this.options.onError?.(error);
      }
      await client.writtenBrief(this.lease, pointId, text);
      context = await client.context(this.lease, resume);
    }
    // Its history would be empty: the session would start knowing nothing of the conversation.
    if (context.writeBrief) throw new Error('The daemon kept asking for a Brief to be written.');
    return context;
  }

  async run() {
    const { client, engine } = this.options;
    try {
      this.heartbeat = setInterval(() => {
        client
          .heartbeat(this.lease)
          .then(({ stop }) => stop && this.stopTurn())
          .catch((error: unknown) => this.onReportError(error));
      }, this.timings.heartbeatMs);
      const workspaceSource = this.lease.workspaceCopyFrom ?? null;
      if (workspaceSource && !(await this.copyWorkspace(workspaceSource))) return;
      const copySource = checkedCopySource(this.lease);
      if (copySource && !(await this.copySession(copySource))) return;
      const resume = this.lease.sessionId !== null;
      const context = await this.contextWithBrief(resume);
      this.history = context.history;
      this.coding = context.coding;
      this.model = context.model;
      this.workspaceReadOnly = context.coding && context.workspaceReadOnly === true;
      this.credentials = JSON.stringify(context.network.credentials);
      this.hosts = JSON.stringify(context.network);
      const spec = checkedRunSpec({
        lease: this.lease,
        context,
        sessionId: this.lease.sessionId ?? randomUUID(),
        toolsUrl: this.options.toolsUrl,
        config: this.options.config,
      });
      this.cutting = spec.cutAtEntryId !== null;
      this.spec = spec;
      const { diskGuard, memoryGate } = this.options;
      if (spec.coding && memoryGate) {
        this.releaseMemory = await memoryGate.acquire(
          this.lease.forkId,
          this.abort.signal,
          (reason) => this.report(() => client.waitingForMemory(this.lease, reason)),
        );
      }
      if (spec.coding && diskGuard) {
        const refusal = await diskGuard.refusal(spec);
        if (refusal) throw new RunRefusedError(refusal);
        this.diskChecks = setInterval(
          () => void this.checkDisk(diskGuard, spec),
          this.timings.diskCheckMs,
        );
      }
      // Getting ready can wait on the network, as for a credential's token, so a stop doesn't wait
      // for it.
      await Promise.race([engine.ready?.(spec), aborted(this.abort.signal)]);
      const engineRun = engine.start(spec);
      this.engineRun = engineRun;
      this.exited = new Promise((resolve) =>
        engineRun.onExit((result) => {
          this.report(() => this.onExit(result));
          void this.reports.then(() => resolve());
        }),
      );
      engineRun.onEvent((event) => this.report(() => this.onEvent(event)));
      await this.inputLoop();
    } catch (error) {
      if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) {
        this.onReportError(error);
      } else if (!this.engineRun && (this.stopping || this.closing)) await this.letGoUnstarted();
      else await this.failAndStop(error instanceof Error ? error.message : String(error));
    } finally {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.clearFollowUpTimer();
      if (this.diskChecks) clearInterval(this.diskChecks);
      await this.exited;
      this.releaseMemory?.();
      await this.reports;
    }
  }

  // The session comes from another fork, as for the new half of a split: copied before the engine
  // resumes it. Without it the fork starts a new session, from its context.
  private async copySession(fromForkId: string) {
    const { client, engine } = this.options;
    const sessionId = this.lease.sessionId!;
    try {
      if (!engine.sessions) throw new Error("This engine can't copy sessions.");
      engine.sessions.copy(fromForkId, this.lease.forkId, sessionId);
    } catch (error) {
      await this.dropSession(
        `Could not copy the session from ${fromForkId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    await client.session(this.lease, sessionId);
    return true;
  }

  // A coding fork's workspace comes from another fork, as for the new half of a split: copied
  // before anything else. The fork is claimed for it even with nothing to answer, and then lets go.
  // A failed copy leaves the fork an empty workspace, which its notices tell it.
  private async copyWorkspace(fromForkId: string) {
    const { client, workspaceOf, diskGuard } = this.options;
    const { forkId, explorationId } = this.lease;
    let error: string | null = null;
    try {
      // The ids name the folders copied from and to.
      if (![fromForkId, forkId, explorationId].every((id) => prefixedIdPattern.test(id))) {
        throw new Error('The fork to copy the workspace from is not valid.');
      }
      if (!workspaceOf) throw new Error('Coding is off on this runner.');
      await copyWorkspace(
        workspaceOf({ forkId: fromForkId, explorationId }),
        workspaceOf({ forkId, explorationId }),
        diskGuard,
      );
    } catch (copyError) {
      error = copyError instanceof Error ? copyError.message : String(copyError);
    }
    const { pending } = await client.workspaceCopied(this.lease, error);
    if (pending) return true;
    this.finished = true;
    await client.release(this.lease);
    return false;
  }

  // The lease goes back with the fork's session given up, so its next run starts a new one.
  private async dropSession(reason: string) {
    if (this.finished) return;
    this.finished = true;
    this.abort.abort();
    this.engineRun?.stop({ immediately: true });
    await this.reportSessionUnusable(reason);
  }

  private async reportSessionUnusable(reason: string) {
    await this.options.client
      .sessionUnusable(this.lease, reason)
      .catch((error: unknown) => this.onReportError(error));
  }

  kill() {
    this.abort.abort();
    this.engineRun?.stop({ immediately: true });
  }

  // Since when this fork's engine has waited with nothing to answer, after answering at least once,
  // or null while it starts, works or ends.
  idleSince() {
    const answered = this.engineRun !== null && this.newestSentId !== null;
    const busy =
      this.turnOpen || this.finished || this.closing || this.stopping || this.runningTasks.size > 0;
    return answered && !busy ? this.idleSinceAt : null;
  }

  async close() {
    if (this.finished) return;
    this.closing = true;
    this.abort.abort();
    this.engineRun?.stop();
    await this.exited;
  }

  private async inputLoop() {
    const { client } = this.options;
    while (!this.finished && !this.closing && !this.stopping) {
      let input: RunInput;
      try {
        input = await client.input(
          this.lease,
          { waitMs: this.timings.inputWaitMs, after: this.newestSentId },
          this.abort.signal,
        );
      } catch (error) {
        if (this.finished || this.closing) return;
        throw error;
      }
      if (input.stop) {
        this.stopTurn();
        return;
      }
      // A container keeps the coding switch, model, credentials and workspace mount it started
      // with, so a change lets this one go between turns. The fork is claimed again for the
      // message, into a container started with the new settings, and resumes the same session.
      const containerChanged =
        input.coding !== this.coding ||
        input.model !== this.model ||
        (this.coding && JSON.stringify(input.network.credentials) !== this.credentials) ||
        (this.coding && input.workspaceReadOnly !== this.workspaceReadOnly);
      if (input.messages.length > 0 && !this.turnOpen && containerChanged) {
        await this.close();
        return;
      }
      // Asked for a fresh container: this one goes now, or when the turn ends. Messages that came
      // meanwhile wait for the new one.
      if (input.restart) this.restartAfterTurn = true;
      if (this.restartAfterTurn && !this.turnOpen) {
        await this.close();
        return;
      }
      // A container that must go takes no more messages: sent into its open turn, they would be
      // answered there, as a factory run's end message was by a container still read-only.
      if (input.messages.length > 0 && (containerChanged || this.restartAfterTurn)) {
        this.restartAfterTurn = true;
        await this.waitForTurnEnd(this.timings.inputWaitMs);
        if (this.isStuck(Date.now())) {
          await this.failAndStop(stuckReason);
          return;
        }
        continue;
      }
      this.followHosts(input.network);
      if (input.messages.length > 0 && this.askingBrief) {
        await Promise.race([this.askEnded, aborted(this.abort.signal)]);
        continue;
      }
      if (input.messages.length > 0) {
        await this.send(input.messages, input.others, input.briefReminder);
        continue;
      }
      if (input.briefAsk && !this.turnOpen) {
        await this.askOnDemand(input.briefAsk);
        continue;
      }
      const now = Date.now();
      if (this.isStuck(now)) {
        await this.failAndStop(stuckReason);
        return;
      }
      const idle = !this.turnOpen && this.runningTasks.size === 0;
      if (idle && now - this.idleSinceAt > this.timings.idleCloseMs) {
        await this.close();
        return;
      }
    }
  }

  // A turn that made no sign of life for too long, unless a background task runs: the engine may
  // wait for it in silence.
  private isStuck(now: number) {
    return (
      this.turnOpen && this.runningTasks.size === 0 && now - this.lastEventAt > this.timings.stuckMs
    );
  }

  // Resolves when the open turn ends, the worker stops, or `ms` pass, whichever comes first.
  private waitForTurnEnd(ms: number) {
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', finish);
        this.turnEnded = () => {};
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.abort.signal.addEventListener('abort', finish);
      this.turnEnded = finish;
      if (!this.turnOpen || this.abort.signal.aborted) finish();
    });
  }

  private async checkDisk(diskGuard: DiskGuard, spec: EngineRunSpec) {
    if (this.finished) return;
    try {
      const verdict = await diskGuard.check(spec);
      if (verdict.stop) {
        await this.failAndStop(verdict.stop);
        return;
      }
      if (!verdict.warning || this.diskWarned || !this.newestSentId) return;
      this.diskWarned = true;
      const activity = {
        afterMessageId: this.newestSentId,
        kind: 'progress',
        text: verdict.warning,
      } as const;
      this.report(() => this.options.client.activity(this.lease, activity));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  // A changed host list goes to the proxy at once, without a new container: dev servers and other
  // shell state survive it. A list the runner refuses fails the fork, as at the start.
  private followHosts(network: RunInput['network']) {
    const hosts = JSON.stringify(network);
    if (!this.coding || hosts === this.hosts) return;
    this.hosts = hosts;
    this.engineRun?.allowHosts(checkedAccess(network, this.options.config).network);
  }

  private async send(
    messages: PendingMessage[],
    others: string | null,
    briefReminder: string | null,
  ) {
    const startsTurn = !this.turnOpen;
    if (!this.turnOpen) {
      this.turnOpen = true;
      this.lastEventAt = Date.now();
      this.turnActive = false;
      await this.options.client.startTurn(this.lease);
    }
    for (const [index, message] of messages.entries()) {
      const notice = index === 0 && this.cutOffNotice ? cutOffNotice : null;
      const reminder = index === 0 && startsTurn ? briefReminder : null;
      const before = index === 0 ? [this.history, others, reminder, notice].filter(Boolean) : [];
      this.engineRun!.send([...before, message.text].join('\n\n'));
      this.history = null;
      this.cutOffNotice = false;
      this.newestSentId = message.id;
      if (!this.turnActive) this.coveredId = message.id;
    }
  }

  private async onEvent(event: EngineEvent) {
    const { client } = this.options;
    this.lastEventAt = Date.now();
    // Claude Code prints `system/init` at the start of every turn, so a follow-up turn shows itself
    // at once, however slowly its first answer comes. A rate limit means it started too.
    if (['session', 'text', 'tool', 'usage', 'rate-limited'].includes(event.type)) {
      if (!this.turnOpen) await this.openTurnOfItsOwn();
      this.turnActive = true;
      this.clearFollowUpTimer();
    }
    switch (event.type) {
      case 'session':
        this.sessionStarted = true;
        if (event.sessionId !== this.recordedSessionId) {
          this.recordedSessionId = event.sessionId;
          await client.session(this.lease, event.sessionId);
        }
        return;
      case 'tool': {
        await this.flushText();
        // A part sent with the tool shows in the answer itself.
        if (event.name.endsWith('__add_part')) return;
        const step = await client.activity(this.lease, {
          afterMessageId: this.newestSentId!,
          kind: 'tool',
          text: event.summary,
        });
        if (event.id) this.stepsAwaitingResult.set(event.id, step.id);
        return;
      }
      case 'tool-result': {
        const stepId = event.toolUseId && this.stepsAwaitingResult.get(event.toolUseId);
        if (!stepId) return;
        this.stepsAwaitingResult.delete(event.toolUseId!);
        // Masked and cut here, as the daemon keeps it, so a long output isn't sent whole.
        await client.activityResult(this.lease, stepId, keptToolResult(event.text));
        return;
      }
      case 'text':
        this.pendingText.push(event.text);
        return;
      case 'usage':
        this.lastUsage = {
          model: event.model,
          contextTokens: event.contextTokens,
          cacheLifetimeMs: event.cacheLifetimeMs,
        };
        await client.usage(this.lease, { ...this.lastUsage, contextWindow: this.contextWindow });
        return;
      case 'heartbeat':
        return;
      case 'task-started':
        this.runningTasks.set(event.taskId, { command: event.command, startedAt: Date.now() });
        await this.reportTasks();
        return;
      case 'tasks-changed': {
        const running = new Map(
          event.tasks.map(({ taskId, command }) => [
            taskId,
            this.runningTasks.get(taskId) ?? { command, startedAt: Date.now() },
          ]),
        );
        this.runningTasks.clear();
        for (const [taskId, task] of running) this.runningTasks.set(taskId, task);
        await this.reportTasks();
        return;
      }
      case 'task-ended':
        this.runningTasks.delete(event.taskId);
        await this.reportTasks();
        return;
      case 'answer-part':
        this.turnAnswer =
          this.turnAnswer?.id === event.answerId
            ? { id: event.answerId, parts: this.turnAnswer.parts + 1 }
            : { id: event.answerId, parts: 1 };
        return;
      case 'rate-limited':
        await client.waiting(
          this.lease,
          event.resetsAt ? new Date(event.resetsAt * 1000).toISOString() : '',
        );
        return;
      case 'turn-finished':
        this.pendingText = [];
        this.stepsAwaitingResult.clear();
        // The window size comes only with the result, after the turn's last usage.
        if (event.contextWindow !== this.contextWindow && this.lastUsage) {
          this.contextWindow = event.contextWindow;
          await client.usage(this.lease, { ...this.lastUsage, contextWindow: this.contextWindow });
        }
        if (event.failed && this.cutting && !this.sessionStarted) {
          await this.dropSession(`The session could not be cut: ${event.answer}`);
          return;
        }
        if (event.failed) {
          await this.failAndStop(event.answer || 'Claude Code reported an error.');
          return;
        }
        const answer = event.answer.trim();
        // A "[no reply]" that carries a Brief still goes to the daemon, which keeps only the Brief.
        // So does the reply to the Brief ask, of which the daemon posts nothing.
        if (answer && (answer !== noReply || this.askingBrief)) {
          await client.answer(this.lease, event.answer, this.newestSentId!, this.askingBrief);
        }
        await this.endTurn();
    }
  }

  // The engine speaks with no message to answer, as when a background task ended: a turn of its
  // own, which answers nothing new and posts what it says as any turn does.
  private async openTurnOfItsOwn() {
    if (this.finished || this.closing || this.stopping || this.newestSentId === null) return;
    this.turnOpen = true;
    this.coveredId = this.newestSentId;
    this.turnActive = false;
    await this.options.client.startTurn(this.lease);
  }

  // Each change of the running tasks goes to the daemon. Once the last one ends, the fork counts
  // as idle from then.
  private async reportTasks() {
    if (this.runningTasks.size === 0) this.idleSinceAt = Date.now();
    await this.options.client.backgroundTasks(
      this.lease,
      [...this.runningTasks].map(([id, { command, startedAt }]) => ({ id, command, startedAt })),
    );
  }

  // A turn ended. It answered the messages sent before it showed any sign of life. Messages sent
  // after that may wait for a turn that follows, so they stay unhandled: if the engine is cut off
  // before that turn ends, they are answered again. If no sign of that turn comes, they were taken
  // into the turn that just ended.
  private async endTurn() {
    const { client } = this.options;
    this.clearFollowUpTimer();
    const covered = this.coveredId ?? this.newestSentId!;
    // The engine goes straight on to the messages sent meanwhile, so its file may already hold the
    // next turn's answer when it is read: this turn records no entry, and a cut here falls back.
    if (covered !== this.newestSentId) {
      await client.finishTurn(this.lease, covered, { more: true });
      this.coveredId = this.newestSentId;
      this.turnActive = false;
      this.lastEventAt = Date.now();
      this.followUpTimer = setTimeout(() => {
        this.followUpTimer = null;
        this.report(async () => {
          if (this.finished || !this.turnOpen || this.turnActive) return;
          await this.endTurn();
        });
      }, this.timings.followUpMs);
      return;
    }
    const { briefAsk } = await client.finishTurn(this.lease, covered, {
      askedBrief: this.askingBrief,
      sessionEntry: this.askingBrief ? undefined : await this.sessionEntry(),
    });
    this.turnAnswer = null;
    this.reportWorkspaceSize();
    // Asked again after a reply to the ask whose Brief was too long; the daemon asks that once.
    if (briefAsk && !this.restartAfterTurn) {
      await this.askForBrief(briefAsk);
      return;
    }
    if (this.askingBrief) {
      this.askingBrief = false;
      this.endAsk();
    }
    this.turnOpen = false;
    this.idleSinceAt = Date.now();
    this.turnEnded();
    if (this.restartAfterTurn) void this.close();
    else this.onIdle();
  }

  // A coding fork's workspace size after each turn, for the page to say what a split would copy.
  private reportWorkspaceSize() {
    const { diskGuard, client } = this.options;
    const spec = this.spec;
    if (!diskGuard || !spec?.coding) return;
    this.report(async () => client.workspaceSize(this.lease, await diskGuard.size(spec)));
  }

  // Where the session stands at the end of a turn, so a later run can cut it there. The Brief ask's
  // turn records none: a cut at the turn before leaves the ask out of the history.
  // The file reaches the runner apart from the stream, so it is looked at again for a moment when it
  // doesn't show the turn's last answer yet.
  private async sessionEntry() {
    const sessionId = this.recordedSessionId;
    const answer = this.turnAnswer;
    const sessions = this.options.engine.sessions;
    if (!sessionId || !answer || !sessions) return undefined;
    for (let look = 1; ; look += 1) {
      try {
        const entryId = sessions.lastEntryId(this.lease.forkId, sessionId, answer);
        if (entryId) return { sessionId, entryId };
      } catch (error) {
        this.options.onError?.(error);
        return undefined;
      }
      if (look === 5) return undefined;
      await sleep(this.timings.sessionEntryWaitMs);
    }
  }

  // The reader asked for a fresh Brief: a turn of its own, which the engine answers from the session
  // it resumed, having seen the fork up to `seenUpTo`.
  private async askOnDemand(ask: NonNullable<RunInput['briefAsk']>) {
    this.newestSentId ??= ask.seenUpTo;
    this.coveredId = this.newestSentId;
    this.turnOpen = true;
    await this.options.client.startTurn(this.lease);
    await this.askForBrief(ask.text);
  }

  // The turn stays open for one more input, which answers with the Brief alone. Asked again, it is
  // still the same ask: messages held for its end keep waiting.
  private async askForBrief(ask: string) {
    if (!this.askingBrief) this.askEnded = new Promise((resolve) => (this.endAsk = resolve));
    this.askingBrief = true;
    this.turnActive = false;
    this.lastEventAt = Date.now();
    await this.options.client.activity(this.lease, {
      afterMessageId: this.newestSentId!,
      kind: 'progress',
      text: 'Updating the Brief',
    });
    this.engineRun!.send(ask);
  }

  private clearFollowUpTimer() {
    if (this.followUpTimer) clearTimeout(this.followUpTimer);
    this.followUpTimer = null;
  }

  private async flushText() {
    const text = this.pendingText.join('\n\n').trim();
    this.pendingText = [];
    if (!text || !this.newestSentId) return;
    await this.options.client.activity(this.lease, {
      afterMessageId: this.newestSentId,
      kind: 'text',
      text,
    });
  }

  // The reader asked to stop: the turn ends at once, without an answer.
  private stopTurn() {
    if (this.finished || this.stopping) return;
    this.stopping = true;
    this.abort.abort();
    this.engineRun?.stop({ immediately: true });
  }

  private async onExit(result: { code: number | null; error?: string }) {
    if (this.finished) return;
    this.finished = true;
    this.abort.abort();
    const { client } = this.options;
    if (this.stopping) {
      if (this.newestSentId) {
        await client.activity(this.lease, {
          afterMessageId: this.newestSentId,
          kind: 'progress',
          text: 'Stopped',
        });
      }
      await client.stopped(this.lease, this.newestSentId);
      return;
    }
    if (!this.turnOpen && (this.closing || result.code === 0)) {
      await client.release(this.lease);
      return;
    }
    if (this.cutting && !this.sessionStarted && !this.closing) {
      await this.reportSessionUnusable(
        `The session could not be cut: ${result.error ?? 'no reason given'}`,
      );
      return;
    }
    // A turn cut off by the runner stopping fails the attempt like a crash, so the fork is claimed
    // again and resumed.
    await client.fail(
      this.lease,
      result.error ??
        (this.closing
          ? 'The runner stopped during the answer.'
          : `Claude Code stopped with exit code ${result.code ?? 'unknown'}.`),
    );
  }

  // Stopped or closed before its container started, such as while it waited for memory.
  private async letGoUnstarted() {
    this.finished = true;
    const { client } = this.options;
    await this.reports;
    await (this.stopping ? client.stopped(this.lease, null) : client.release(this.lease)).catch(
      (error: unknown) => this.onReportError(error),
    );
  }

  private async failAndStop(reason: string) {
    if (this.finished) return;
    this.finished = true;
    this.abort.abort();
    this.engineRun?.stop({ immediately: true });
    await this.options.client
      .fail(this.lease, reason)
      .catch((error: unknown) => this.onReportError(error));
  }

  // Reports go out one at a time, in the order the engine produced them.
  private report(work: () => Promise<unknown>) {
    this.reports = this.reports.then(work).catch((error: unknown) => this.onReportError(error));
  }

  // Another runner holds the fork, or works for the backend, now: stop at once and report nothing
  // more.
  private onReportError(error: unknown) {
    if (error instanceof RunnerReplacedError) this.options.onReplaced?.(error.message);
    if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) {
      this.finished = true;
      this.abort.abort();
      this.engineRun?.stop({ immediately: true });
      return;
    }
    this.options.onError?.(error);
  }
}
