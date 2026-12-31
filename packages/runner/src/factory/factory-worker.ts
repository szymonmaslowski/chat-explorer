import { randomUUID } from 'node:crypto';
import {
  awaitsDoneScan,
  isActiveFactoryState,
  phaseOf,
  type FactoryLease,
  type FactoryPhaseRole,
  type FactoryRun,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import type { ClaudeModel } from '@chat-explorer/shared/models.js';
import type { ScanResult } from '../../scan/workspace-scan.mjs';
import { RunnerReplacedError, StaleLeaseError, type RunnerClient } from '../client.js';
import type { Engine, EngineEvent, EngineRun } from '../engine.js';
import type { MemoryGate } from '../memory-gate.js';
import type { RunnerConfig } from '../runner-config.js';
import { phaseNetwork } from '../run-spec.js';
import { builderMessage, outsideDiffFile, reviewerMessage } from './phase-messages.js';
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
}

export const defaultFactoryTimings: FactoryTimings = { heartbeatMs: 20_000, stuckMs: 15 * 60_000 };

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
}

const roleNames: Record<FactoryPhaseRole, string> = { builder: 'Builder', reviewer: 'Reviewer' };

// A phase that couldn't give a result: the run stops failed, with this as the reason.
class PhaseFailedError extends Error {}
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
      const reply = await this.runPhase('builder', builderMessage({ run, workspace }), {}, (text) =>
        parseBuilderReport(text),
      );
      const scan = await this.scanSince(run.progress.builtScan ?? run.progress.startScan);
      this.lastScan = scan;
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
    const review = await this.runPhase('reviewer', message, files, (text) =>
      parseReviewerReport(text, openIds),
    );
    this.lastScan = null;
    await this.report({ type: 'reviewed', report: review });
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
        phaseDiffSince: null,
      }),
    );
    // A repository removed earlier in the run stays reported, since the review covers the whole run.
    const removed = [...result.removed];
    for (const earlier of previous?.removed ?? []) {
      if (!removed.some((repo) => repo.path === earlier.path)) removed.push(earlier);
    }
    return { ...result, removed: previous === null ? result.removed : removed };
  }

  private async runPhase<Reply>(
    role: FactoryPhaseRole,
    message: string,
    tmpFiles: Record<string, string>,
    parse: (text: string) => Reply,
  ): Promise<Reply> {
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
    try {
      await this.unlessInterrupted(engine.ready?.() ?? Promise.resolve());
      const phase = engine.startPhase({
        forkId: this.run.forkId,
        explorationId: this.run.explorationId,
        role,
        model: phaseModel,
        sessionId,
        resume: known !== undefined,
        network: phaseNetwork(config),
        signing,
        tmpFiles,
      });
      this.phase = phase;
      const turns = this.turns(phase, role, async (startedSession) => {
        if (this.sessions[role] === startedSession) return;
        this.sessions[role] = startedSession;
        await client.factorySession(this.run.id, this.lease.leaseId, role, startedSession);
      });
      try {
        phase.send(message);
        const first = await this.unlessInterrupted(turns.next());
        try {
          return parse(first);
        } catch (error) {
          if (!(error instanceof PhaseOutputError)) throw error;
          phase.send(jsonRetryPrompt);
          const second = await this.unlessInterrupted(turns.next());
          try {
            return parse(second);
          } catch (retryError) {
            if (!(retryError instanceof PhaseOutputError)) throw retryError;
            throw new PhaseFailedError(
              `The ${roleNames[role]}'s reply wasn't the JSON asked for, twice: ${retryError.message}`,
            );
          }
        }
      } finally {
        phase.stop();
        await turns.exited;
        this.phase = null;
      }
    } finally {
      release?.();
    }
  }

  // The phase's turns as they finish, one answer at a time, and its exit.
  private turns(
    phase: EngineRun,
    role: FactoryPhaseRole,
    onSession: (sessionId: string) => Promise<void>,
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
        failure ??= new PhaseFailedError(
          `The ${roleNames[role]}'s container stopped before it answered${result.error ? `: ${result.error}` : ''}.`,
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
