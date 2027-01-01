import { randomUUID } from 'node:crypto';
import {
  awaitsDoneScan,
  cappedEntry,
  isActiveFactoryState,
  phaseOf,
  type BuilderReport,
  type ContainerExit,
  type FactoryLease,
  type FactoryPhaseRole,
  type FactoryRun,
  type NewTranscriptEntry,
  type PhaseScan,
  type ReviewerReport,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import type { ClaudeModel } from '@chat-explorer/shared/models.js';
import type { ScanResult } from '../../scan/workspace-scan.mjs';
import { RunnerReplacedError, StaleLeaseError, type RunnerClient } from '../client.js';
import type { Engine, EngineEvent, EngineRun } from '../engine.js';
import type { MemoryGate } from '../memory-gate.js';
import type { RunnerConfig } from '../runner-config.js';
import { phaseNetwork } from '../run-spec.js';
import { containerExitOf, exitReason, hostSleptNote } from './phase-failure.js';
import { builderMessage, outsideDiffFile, reviewerMessage } from './phase-messages.js';
import { SleepWatch } from './sleep-watch.js';
import {
  jsonRetryPrompt,
  parseBuilderReport,
  parseReviewerReport,
  PhaseOutputError,
} from './phase-output.js';

// Both phases run on the most capable model.
export const phaseModel: ClaudeModel = 'opus';

export interface FactoryTimings {
  heartbeatMs: number;
  // A phase that reports nothing for this long is stuck, and the run stops failed.
  stuckMs: number;
  // How long a phase's transcript entries wait to go to the daemon together.
  transcriptFlushMs: number;
  // How often a phase's sleep watch ticks.
  sleepCheckMs: number;
}

export const defaultFactoryTimings: FactoryTimings = {
  heartbeatMs: 20_000,
  stuckMs: 15 * 60_000,
  transcriptFlushMs: 1_000,
  sleepCheckMs: 10_000,
};

// A batch goes at once when it has this many entries.
const transcriptBatchSize = 50;

export interface FactoryWorkerOptions {
  client: RunnerClient;
  engine: Engine;
  config: RunnerConfig;
  // Where the phases see the workspace, which their messages name.
  workspaceOf: (run: FactoryRun) => string;
  memoryGate?: MemoryGate;
  timings: FactoryTimings;
  onError?: (error: unknown) => void;
  onReplaced?: (reason: string) => void;
  // The wall clock the sleep watch reads; tests move it to stand for a sleep.
  now?: () => number;
}

const roleNames: Record<FactoryPhaseRole, string> = { builder: 'Builder', reviewer: 'Reviewer' };

// What a phase resumed in its session after its container stopped is told first.
export const resumeNote =
  'Your container was stopped before you answered, probably because the host slept. Your work so far is in the workspace: check it and carry on, then reply with the JSON as before.';

// A container that stopped with no answer, no error code, no signal and nothing on its standard
// error was stopped from outside rather than crashing. Our own stops come only with a cancel or
// after an answer, so a signal here is no interruption of ours.
const interruptedExit = (exit: ContainerExit) =>
  (exit.code === 0 || exit.code === null) &&
  exit.signal === null &&
  !exit.outOfMemory &&
  exit.stderrTail === '';

// Whether a phase whose container stopped goes on once in its session: after a sleep of the
// computer, which can stop it by any means, or an interruption from outside. A container the kernel
// killed for memory crashed, and would again, so it never does.
const resumable = (exit: ContainerExit, hostSlept: boolean) =>
  !exit.outOfMemory && (hostSlept || interruptedExit(exit));

// A phase that couldn't give a result: the run stops failed, with this as the reason.
class PhaseFailedError extends Error {
  // `exit`: what the runtime said of a container that stopped without answering.
  constructor(
    message: string,
    readonly exit: ContainerExit | null = null,
  ) {
    super(message);
  }
}
// The fork called stop_factory, or the runner is stopping.
class InterruptedError extends Error {}

const toWorkspaceScan = (result: ScanResult): WorkspaceScan => ({
  snapshot: result.snapshot,
  repos: result.repos.map(({ path, head, base, branch, clean, uncommitted, remotes }) => ({
    path,
    head,
    base,
    branch,
    clean,
    uncommitted,
    remotes,
  })),
  removed: result.removed,
  takenAt: Date.now(),
});

// A phase's input as its record keeps it: a scan with its index, from the Reviewer's message.
const phaseScanOf = (result: ScanResult): PhaseScan => ({
  repos: result.repos.map(
    ({ path, branch, head, base, diffFrom, roundFrom, clean, changes, moreChanges }) => ({
      path,
      branch,
      head,
      base,
      diffFrom,
      roundFrom,
      clean,
      changes,
      moreChanges,
    }),
  ),
  outside: { changes: result.outside.changes, moreChanges: result.outside.moreChanges },
  takenAt: Date.now(),
});

// A Builder's input: the run's last scan, which keeps no index.
const phaseScanOfStored = (scan: WorkspaceScan): PhaseScan => ({
  repos: scan.repos.map(({ path, branch, head, base, clean }) => ({
    path,
    branch: branch ?? null,
    head,
    base,
    diffFrom: null,
    roundFrom: null,
    clean,
    changes: [],
    moreChanges: 0,
  })),
  outside: { changes: [], moreChanges: 0 },
  takenAt: scan.takenAt,
});

// What a phase did, as transcript entries, sent to the daemon in batches, in order.
class TranscriptReporter {
  private pending: NewTranscriptEntry[] = [];
  private sending: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly send: (entries: NewTranscriptEntry[]) => Promise<unknown>,
    private readonly flushMs: number,
    private readonly onError: (error: unknown) => void,
  ) {}

  add(entry: Omit<NewTranscriptEntry, 'truncated'>) {
    this.pending.push(cappedEntry(entry));
    if (this.pending.length >= transcriptBatchSize) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), this.flushMs);
  }

  // Sends what waits, and resolves once every batch so far has gone.
  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = this.pending.splice(0);
    if (batch.length > 0) {
      this.sending = this.sending
        .then(() => this.send(batch))
        .then(
          () => {},
          (error: unknown) => this.onError(error),
        );
    }
    return this.sending;
  }
}

const transcriptEntryOf = (event: EngineEvent): Omit<NewTranscriptEntry, 'truncated'> | null => {
  if (event.type === 'text')
    return { kind: 'text', toolName: null, stepId: null, text: event.text };
  if (event.type === 'tool') {
    return { kind: 'tool', toolName: event.name, stepId: event.id ?? null, text: event.summary };
  }
  if (event.type === 'tool-result') {
    return {
      kind: 'tool-result',
      toolName: null,
      stepId: event.toolUseId ?? null,
      text: event.text,
    };
  }
  return null;
};

// One factory run, driven from the state it is in: a run claimed after a restart picks up the
// phase that was cut off, resuming its session.
export class FactoryWorker {
  private run: FactoryRun;
  private readonly sessions: FactoryLease['sessions'];
  private phase: EngineRun | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  // Set once the run must end here: the fork's reason to stop, or the runner's own stop.
  private interrupt: { cancelled: string } | { closing: true } | null = null;
  private wakeInterrupt: () => void = () => {};
  private readonly interrupted = new Promise<void>((resolve) => (this.wakeInterrupt = resolve));
  private readonly abort = new AbortController();
  private lastScan: ScanResult | null = null;

  constructor(
    private readonly lease: FactoryLease,
    private readonly options: FactoryWorkerOptions,
  ) {
    this.run = lease.run;
    this.sessions = { ...lease.sessions };
  }

  get forkId() {
    return this.run.forkId;
  }

  async drive() {
    const { client } = this.options;
    this.heartbeat = setInterval(() => {
      client
        .factoryHeartbeat(this.run.id, this.lease.leaseId)
        .then(({ stop }) => stop !== null && this.cancel(stop))
        .catch((error: unknown) => this.onReportError(error));
    }, this.options.timings.heartbeatMs);
    try {
      if (this.lease.stopRequested) this.cancel('Stopped before it started.');
      while (isActiveFactoryState(this.run.state) && !this.interrupt) await this.step();
    } catch (error) {
      if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) {
        this.onReportError(error);
      } else if (!(error instanceof InterruptedError)) {
        const reason = error instanceof Error ? error.message : String(error);
        await this.report({ type: 'stop', reason: 'failed', detail: reason }).catch(() => {});
      }
    } finally {
      if (this.heartbeat) clearInterval(this.heartbeat);
    }
    if (this.interrupt && 'cancelled' in this.interrupt && isActiveFactoryState(this.run.state)) {
      const detail = this.interrupt.cancelled;
      await this.report({ type: 'stop', reason: 'cancelled', detail }).catch(() => {});
    }
  }

  // The fork asked to stop: the phase is killed, and the run ends Stopped.
  cancel(reason: string) {
    if (this.interrupt) return;
    this.interrupt = { cancelled: reason };
    this.wakeInterrupt();
    this.abort.abort();
    this.phase?.stop({ immediately: true });
  }

  // The runner is stopping: the phase is killed and the run left as it is, for the next runner.
  close() {
    if (this.interrupt) return;
    this.interrupt = { closing: true };
    this.wakeInterrupt();
    this.abort.abort();
    this.phase?.stop({ immediately: true });
  }

  private async step() {
    const run = this.run;
    if (!run.progress.startScan) {
      const scan = await this.scan(null, null);
      await this.report({ type: 'start-scanned', scan: toWorkspaceScan(scan) });
      return;
    }
    if (!isActiveFactoryState(run.state)) return;
    if (awaitsDoneScan(run)) {
      const scan = await this.scanSince(run.progress.builtScan);
      await this.report({ type: 'done-scanned', scan: toWorkspaceScan(scan) });
      return;
    }
    const workspace = this.options.workspaceOf(run);
    if (phaseOf(run.state) === 'builder') {
      const before = run.progress.builtScan ?? run.progress.startScan;
      const { reply, phaseId, watch } = await this.runPhase(
        'builder',
        builderMessage({ run, workspace }),
        phaseScanOfStored(before),
        {},
        (text) => parseBuilderReport(text),
      );
      // The phase answered whatever the scan after it gives: a scan that fails stops the run, with
      // its error as the run's stop detail, and the phase keeps its reply.
      let scan: ScanResult;
      try {
        scan = await this.scanSince(before);
      } catch (error) {
        await this.endPhase(phaseId, reply, null, watch.slept);
        throw error;
      }
      this.lastScan = scan;
      await this.endPhase(phaseId, reply, phaseScanOf(scan), watch.slept);
      await this.report({ type: 'built', report: reply, scan: toWorkspaceScan(scan) });
      return;
    }
    // After a restart the Builder's scan is gone; the workspace hasn't changed since, as the
    // Reviewer can't write to it.
    const scan = this.lastScan ?? (await this.scanSince(run.progress.builtScan));
    const message = reviewerMessage({ run, workspace, scan });
    const files =
      scan.outside.changes.length > 0
        ? { [outsideDiffFile.replace(/^\/tmp\//, '')]: scan.outside.diff }
        : {};
    const openIds = run.progress.findings.map((finding) => finding.id);
    const {
      reply: review,
      phaseId,
      watch,
    } = await this.runPhase('reviewer', message, phaseScanOf(scan), files, (text) =>
      parseReviewerReport(text, openIds),
    );
    this.lastScan = null;
    await this.endPhase(phaseId, review, null, watch.slept);
    await this.report({ type: 'reviewed', report: review });
  }

  // A phase that answered ends with its report, and a Builder's with the scan after it.
  private async endPhase(
    phaseId: string,
    report: BuilderReport | ReviewerReport,
    afterScan: PhaseScan | null,
    hostSlept: boolean,
  ) {
    await this.options.client
      .factoryPhaseEnd(this.run.id, this.lease.leaseId, phaseId, {
        outcome: 'answered',
        failure: null,
        exit: null,
        hostSlept,
        report,
        afterScan,
      })
      .catch((error: unknown) => this.onReportError(error));
  }

  // A phase that didn't answer ends with why. A lease another runner holds now leaves its record
  // to that runner.
  private async endUnanswered(phaseId: string, error: unknown, hostSlept: boolean) {
    if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) return;
    const interrupt = this.interrupt;
    const end =
      interrupt && 'cancelled' in interrupt
        ? { outcome: 'cancelled' as const, failure: interrupt.cancelled }
        : interrupt
          ? { outcome: 'interrupted' as const, failure: 'The runner stopped.' }
          : {
              outcome: 'failed' as const,
              failure: error instanceof Error ? error.message : String(error),
            };
    await this.options.client
      .factoryPhaseEnd(this.run.id, this.lease.leaseId, phaseId, {
        ...end,
        exit: error instanceof PhaseFailedError ? error.exit : null,
        hostSlept,
        report: null,
        afterScan: null,
      })
      .catch((reportError: unknown) => this.onReportError(reportError));
  }

  private scanSince(previous: WorkspaceScan | null) {
    return this.scan(previous, this.run.progress.startScan?.snapshot ?? null);
  }

  private async scan(previous: WorkspaceScan | null, startSnapshot: string | null) {
    const { engine } = this.options;
    if (!engine.scanWorkspace) throw new PhaseFailedError('This runner cannot scan workspaces.');
    const result = await this.unlessInterrupted(
      engine.scanWorkspace({
        forkId: this.run.forkId,
        explorationId: this.run.explorationId,
        previous: previous?.repos.map(({ path, head, base }) => ({ path, head, base })) ?? null,
        reviewed:
          this.run.progress.reviewedScan?.repos.map(({ path, head }) => ({ path, head })) ?? null,
        startSnapshot,
      }),
    );
    // A repository removed earlier in the run stays reported, since the review covers the whole run.
    const removed = [...result.removed];
    for (const earlier of previous?.removed ?? []) {
      if (!removed.some((repo) => repo.path === earlier.path)) removed.push(earlier);
    }
    return { ...result, removed: previous === null ? result.removed : removed };
  }

  // Runs a phase from its message to a reply that parses, recording it as it starts, its transcript
  // as it works, and how it ended when it didn't answer. The caller ends an answered one.
  private async runPhase<Reply>(
    role: FactoryPhaseRole,
    message: string,
    inputScan: PhaseScan,
    tmpFiles: Record<string, string>,
    parse: (text: string) => Reply,
  ): Promise<{ reply: Reply; phaseId: string; watch: SleepWatch }> {
    const { engine, config, memoryGate, client } = this.options;
    if (!engine.startPhase) throw new PhaseFailedError('This runner cannot run factory phases.');
    const known = this.sessions[role];
    const sessionId = known ?? randomUUID();
    const signingName = this.lease.credentials.find((name) =>
      config.coding.credentials.some((c) => c.name === name && c.type === 'signing'),
    );
    const signing =
      role === 'builder'
        ? (config.coding.credentials.find((credential) => credential.name === signingName) ?? null)
        : null;
    const gateKey = `factory:${this.run.forkId}`;
    const release = memoryGate
      ? await this.unlessInterrupted(memoryGate.acquire(gateKey, this.abort.signal, () => {}))
      : null;
    let phaseId: string | null = null;
    let transcript: TranscriptReporter | null = null;
    const watch = new SleepWatch(this.options.timings.sleepCheckMs, this.options.now);
    try {
      await this.unlessInterrupted(engine.ready?.() ?? Promise.resolve());
      watch.start();
      const record = await client.factoryPhaseStart(this.run.id, this.lease.leaseId, {
        role,
        model: phaseModel,
        effort: null,
        message,
        inputScan,
      });
      phaseId = record.id;
      const recordId = record.id;
      transcript = new TranscriptReporter(
        (entries) => client.factoryTranscript(this.run.id, this.lease.leaseId, recordId, entries),
        this.options.timings.transcriptFlushMs,
        (error) => this.onReportError(error),
      );
      // A container stopped by the host, as when it slept, cost the phase nothing but its turn: the
      // phase goes on once in its session. A second stop, or a crash, fails it.
      let resumedAfter: string | null = null;
      for (;;) {
        const started = this.sessions[role];
        const phase = await engine.startPhase({
          forkId: this.run.forkId,
          explorationId: this.run.explorationId,
          role,
          model: phaseModel,
          sessionId: started ?? sessionId,
          resume: started !== undefined,
          network: phaseNetwork(config),
          signing,
          tmpFiles,
        });
        // A stop that came while it started found no phase to stop.
        if (this.interrupt) {
          phase.stop({ immediately: true });
          throw new InterruptedError();
        }
        this.phase = phase;
        const reporter = transcript;
        const turns = this.turns(
          phase,
          role,
          async (startedSession) => {
            if (this.sessions[role] === startedSession) return;
            this.sessions[role] = startedSession;
            await client.factorySession(this.run.id, this.lease.leaseId, role, startedSession);
          },
          (entry) => reporter.add(entry),
        );
        try {
          // A session that never started has nothing to go on from, so it gets the message again.
          phase.send(resumedAfter !== null && started !== undefined ? resumeNote : message);
          const first = await this.unlessInterrupted(turns.next());
          try {
            return { reply: parse(first), phaseId, watch };
          } catch (error) {
            if (!(error instanceof PhaseOutputError)) throw error;
            phase.send(jsonRetryPrompt);
            const second = await this.unlessInterrupted(turns.next());
            try {
              return { reply: parse(second), phaseId, watch };
            } catch (retryError) {
              if (!(retryError instanceof PhaseOutputError)) throw retryError;
              throw new PhaseFailedError(
                `The ${roleNames[role]}'s reply wasn't the JSON asked for, twice: ${retryError.message}`,
              );
            }
          }
        } catch (error) {
          const exit = error instanceof PhaseFailedError ? error.exit : null;
          if (!exit || this.interrupt) throw error;
          watch.tick();
          if (resumedAfter === null && resumable(exit, watch.slept)) {
            resumedAfter = watch.slept ? 'the computer slept during the phase' : exitReason(exit);
            await transcript.flush();
            await client.factoryPhaseResume(
              this.run.id,
              this.lease.leaseId,
              recordId,
              resumedAfter,
            );
            continue;
          }
          if (resumedAfter === null) throw error;
          throw new PhaseFailedError(
            `The ${roleNames[role]}'s container stopped before it answered, twice: first ${resumedAfter}; then ${exitReason(exit)}.`,
            exit,
          );
        } finally {
          phase.stop();
          await turns.exited;
          this.phase = null;
        }
      }
    } catch (error) {
      await transcript?.flush();
      const hostSlept = watch.stop();
      // A sleep is often why a phase stopped making progress or lost its container.
      const failure =
        error instanceof PhaseFailedError && hostSlept
          ? new PhaseFailedError(`${error.message} ${hostSleptNote}`, error.exit)
          : error;
      if (phaseId !== null) await this.endUnanswered(phaseId, failure, hostSlept);
      throw failure;
    } finally {
      watch.stop();
      await transcript?.flush();
      release?.();
    }
  }

  // The phase's turns as they finish, one answer at a time, and its exit.
  private turns(
    phase: EngineRun,
    role: FactoryPhaseRole,
    onSession: (sessionId: string) => Promise<void>,
    onTranscript: (entry: Omit<NewTranscriptEntry, 'truncated'>) => void,
  ) {
    const answers: string[] = [];
    let failure: Error | null = null;
    let wake: () => void = () => {};
    let lastEventAt = Date.now();
    const stuckCheck = setInterval(
      () => {
        if (Date.now() - lastEventAt > this.options.timings.stuckMs) {
          failure = new PhaseFailedError(`The ${roleNames[role]} stopped making progress.`);
          wake();
          phase.stop({ immediately: true });
        }
      },
      Math.min(this.options.timings.stuckMs, 30_000),
    );
    phase.onEvent((event: EngineEvent) => {
      lastEventAt = Date.now();
      // A phase waiting for the usage limit isn't stuck until well after it resets.
      if (event.type === 'rate-limited' && event.resetsAt) {
        lastEventAt = Math.max(lastEventAt, event.resetsAt * 1000);
      }
      if (event.type === 'session') {
        void onSession(event.sessionId).catch((error: unknown) => this.onReportError(error));
      }
      const entry = transcriptEntryOf(event);
      if (entry) onTranscript(entry);
      if (event.type !== 'turn-finished') return;
      if (event.failed) {
        failure = new PhaseFailedError(
          `The ${roleNames[role]} reported an error: ${event.answer || 'no detail'}`,
        );
      } else answers.push(event.answer);
      wake();
    });
    const exited = new Promise<void>((resolve) =>
      phase.onExit((result) => {
        clearInterval(stuckCheck);
        const exit = result.exit ?? containerExitOf(result.code, result.error ?? '');
        failure ??= new PhaseFailedError(
          `The ${roleNames[role]}'s container stopped before it answered: ${exitReason(exit)}.`,
          exit,
        );
        wake();
        resolve();
      }),
    );
    const next = async () => {
      for (;;) {
        const answer = answers.shift();
        if (answer !== undefined) return answer;
        if (failure) throw failure;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    };
    return { next, exited };
  }

  private async unlessInterrupted<Result>(work: Promise<Result>) {
    const result = await Promise.race([work, this.interrupted.then(() => null)]);
    if (this.interrupt) throw new InterruptedError();
    return result as Result;
  }

  private async report(event: Parameters<RunnerClient['factoryReport']>[2]) {
    try {
      this.run = await this.options.client.factoryReport(this.run.id, this.lease.leaseId, event);
    } catch (error) {
      if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) throw error;
      this.options.onError?.(error);
      throw new InterruptedError();
    }
  }

  private onReportError(error: unknown) {
    if (error instanceof RunnerReplacedError) this.options.onReplaced?.(error.message);
    if (error instanceof StaleLeaseError || error instanceof RunnerReplacedError) {
      this.close();
      return;
    }
    this.options.onError?.(error);
  }
}
