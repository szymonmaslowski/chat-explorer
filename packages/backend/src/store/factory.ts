import { randomBytes } from 'node:crypto';
import {
  awaitsDoneScan,
  cappedEntry,
  emptyFactoryProgress,
  factoryRoundLimit,
  factoryRunSummary,
  FactoryTransitionError,
  isActiveFactoryState,
  nextFactoryStep,
  phaseOf,
  transcriptMaxEntries,
  transcriptMaxLength,
  type BuilderReport,
  type ContainerExit,
  type FactoryEvent,
  type FactoryPhaseOutcome,
  type FactoryRunDetail,
  type GateRecord,
  type NewTranscriptEntry,
  type PhaseScan,
  type ReviewerReport,
  type TranscriptPage,
  type FactoryLease,
  type FactoryPhaseRole,
  type FactoryProgress,
  type FactoryRun,
  type FactoryState,
  type FactoryStopReason,
  type GateRequest,
  type GateVerdict,
  type OpenFinding,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import type { Database } from '../db/database.js';
import { StoreError } from './errors.js';
import { newId } from './ids.js';
import type { EventBus } from './event-bus.js';
import {
  shownPhaseColumns,
  toFactoryPhase,
  toTranscriptEntry,
  type FactoryPhaseRow,
  type ShownFactoryPhaseRow,
  type TranscriptEntryRow,
} from './factory-phases.js';
import type { ChatStore } from './store.js';

// As long as a fork's lease: a runner that stops heartbeating lets its runs go to the next one.
export const factoryLeaseMs = 60_000;
// How long post_review_gate waits for the runner's verdict.
export const gateWaitMs = 60_000;

export interface FactoryRunRow {
  id: string;
  fork_id: string;
  exploration_id: string;
  task: string;
  state: FactoryState;
  round: number;
  stop_reason: FactoryStopReason | null;
  progress: string;
  stop_requested: string | null;
  lease_id: string | null;
  runner_id: string | null;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
  phase_history: number;
  gates: string;
}

export const toFactoryRun = (row: FactoryRunRow): FactoryRun => ({
  id: row.id,
  forkId: row.fork_id,
  explorationId: row.exploration_id,
  task: row.task,
  state: row.state,
  round: row.round,
  stopReason: row.stop_reason,
  progress: { ...emptyFactoryProgress, ...(JSON.parse(row.progress) as FactoryProgress) },
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  endedAt: row.ended_at,
});

const stopReasonText: Record<FactoryStopReason, string> = {
  round_limit: `the review still had findings open after ${factoryRoundLimit} rounds`,
  failed: 'a phase failed',
  cancelled: 'it was stopped with stop_factory',
};

function scanText(scan: WorkspaceScan | null) {
  if (!scan || (scan.repos.length === 0 && scan.removed.length === 0)) {
    return 'No git repository in the workspace.';
  }
  const repos = scan.repos.map(
    (repo) =>
      `- \`${repo.path}\`: ${repo.head ? `at \`${repo.head}\`` : 'no commit yet'}, ${repo.clean ? 'clean' : 'with uncommitted changes, so no pull request from it can pass the gate'}`,
  );
  const removed = scan.removed.map(
    (repo) => `- \`${repo.path}\`: removed, was at \`${repo.head ?? 'no commit'}\``,
  );
  return [...repos, ...removed].join('\n');
}

const findingsText = (findings: OpenFinding[]) =>
  findings
    .map(
      (finding) =>
        `- **${finding.severity}** \`${finding.path}${finding.line === null ? '' : `:${finding.startLine ?? finding.line}-${finding.line}`}\` (${finding.id}): ${finding.body}${finding.answer ? `\n  Builder: ${finding.answer.status}, ${finding.answer.note}` : ''}`,
    )
    .join('\n');

// What the fork reads when its run ends: a message under the factory's header, which wakes it.
// `anotherRunActive`: another run of the fork holds the workspace, so it stays read-only.
export function endMessage(run: FactoryRun, anotherRunActive = false) {
  const rounds = `${run.round} review round${run.round === 1 ? '' : 's'}`;
  const writable = anotherRunActive ? '' : 'The workspace is writable again. ';
  if (run.state === 'done') {
    return [
      `The factory run is Done after ${rounds}: the Reviewer approved with nothing open.`,
      `**Summary:** ${run.progress.reviewSummary ?? ''}`,
      `**Builder's report:** ${run.progress.builderReport?.summary ?? ''}\nChecks: ${run.progress.builderReport?.checks ?? ''}`,
      `**Reviewed state:**\n${scanText(run.progress.doneScan)}`,
      `${writable}To land a repository as a pull request, push it and open the pull request, then call post_review_gate with its number and the repository path. The gate passes only for the head reviewed here, so commit nothing more before it.`,
    ].join('\n\n');
  }
  const reason = run.stopReason ? stopReasonText[run.stopReason] : 'it stopped';
  const detail = run.progress.stopDetail ? `\n\n${run.progress.stopDetail}` : '';
  const open =
    run.progress.findings.length > 0
      ? `\n\n**Findings still open:**\n${findingsText(run.progress.findings)}`
      : '';
  return `The factory run Stopped after ${rounds}, because ${reason}.${detail}${open}\n\n${writable}Nothing it built has passed the review.`;
}

// Factory runs: started by a fork's tool, driven by the runner, ended with a message to the fork.
// The runner reports what each phase did, and the transitions themselves happen here, so a run
// can only move the way the shared rules allow.
export class FactoryStore {
  private readonly listeners = new Set<() => void>();
  private readonly gates = new Map<
    string,
    { request: GateRequest; claimed: boolean; settle: (verdict: GateVerdict) => void }
  >();

  constructor(
    private readonly db: Database,
    private readonly chats: ChatStore,
    // A fork's changes of lease wake the runners waiting to claim its run.
    private readonly bus: EventBus,
    private readonly forks: {
      // Lets a fork's container go once its turn ends, so the next one starts read-only.
      restart: (forkId: string) => void;
      // Something holds the fork that can write its workspace: a container started read-write, or
      // a terminal session, which no mount can make read-only.
      writing: (forkId: string) => boolean;
      heldByTerminal: (forkId: string) => boolean;
    },
    private readonly now: () => number = Date.now,
  ) {}

  activeRun(forkId: string) {
    const row = this.db.get<FactoryRunRow>(
      'SELECT * FROM factory_runs WHERE fork_id = ? AND ended_at IS NULL',
      forkId,
    );
    return row ? toFactoryRun(row) : null;
  }

  latestRun(forkId: string) {
    const row = this.db.get<FactoryRunRow>(
      'SELECT * FROM factory_runs WHERE fork_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      forkId,
    );
    return row ? toFactoryRun(row) : null;
  }

  start(forkId: string, task: string, options: { fresh?: boolean } = {}) {
    const fork = this.chats.requireWritableFork(forkId);
    if (fork.coding !== 1) {
      throw new StoreError('invalid', 'The factory runs only in a coding fork.');
    }
    if (!task.trim()) throw new StoreError('invalid', 'Describe the task for the factory.');
    if (this.forks.heldByTerminal(forkId)) {
      throw new StoreError(
        'invalid',
        "A terminal session answers this fork, and its workspace can't be made read-only for a run. Hand the fork back to the runner first.",
      );
    }
    if (this.activeRun(forkId)) {
      throw new StoreError('invalid', 'A factory run is already active in this fork.');
    }
    const id = `factory_${newId()}`;
    const now = this.now();
    this.db.transaction(() => {
      if (options.fresh) this.db.run('DELETE FROM factory_sessions WHERE fork_id = ?', forkId);
      this.db.run(
        `INSERT INTO factory_runs (id, fork_id, exploration_id, task, state, round, progress,
           created_at, updated_at, phase_history)
         VALUES (?, ?, ?, ?, 'building', 0, ?, ?, ?, 1)`,
        id,
        forkId,
        fork.exploration_id,
        task.trim(),
        JSON.stringify(emptyFactoryProgress),
        now,
        now,
      );
    });
    this.forks.restart(forkId);
    this.wake();
    const run = this.requireRun(id);
    this.publishRun(run);
    return run;
  }

  // A run no runner holds ends at once; one a runner holds ends once it has killed its phase.
  requestStop(forkId: string, reason: string) {
    const run = this.activeRun(forkId);
    if (!run) throw new StoreError('invalid', 'No factory run is active in this fork.');
    const row = this.requireRow(run.id);
    if (row.lease_id === null || (row.lease_expires_at ?? 0) <= this.now()) {
      return this.applyEvent(run.id, { type: 'stop', reason: 'cancelled', detail: reason });
    }
    this.db.run(
      'UPDATE factory_runs SET stop_requested = ? WHERE id = ?',
      reason.trim() || 'Stopped.',
      run.id,
    );
    this.wake();
    return run;
  }

  // The page's Stop on one run: only while it is the fork's active run.
  stopRun(runId: string, reason: string) {
    const run = this.requireRun(runId);
    if (this.activeRun(run.forkId)?.id !== runId) {
      throw new StoreError('invalid', 'This factory run has already ended.');
    }
    return factoryRunSummary(this.requestStop(run.forkId, reason));
  }

  // A run waits until nothing that can write holds its fork: the turn that started it has ended,
  // and the fork's next container, if any, mounts the workspace read-only.
  claimable() {
    return this.db
      .all<FactoryRunRow>(
        `SELECT factory_runs.* FROM factory_runs
         JOIN explorations ON explorations.id = factory_runs.exploration_id
         WHERE factory_runs.ended_at IS NULL AND explorations.deleted_at IS NULL
           AND (factory_runs.lease_id IS NULL OR factory_runs.lease_expires_at <= ?)
         ORDER BY factory_runs.created_at`,
        this.now(),
      )
      .map(toFactoryRun)
      .filter((run) => !this.forks.writing(run.forkId));
  }

  claim(runId: string, runnerId: string): FactoryLease | null {
    if (this.forks.writing(this.requireRow(runId).fork_id)) return null;
    const leaseId = randomBytes(12).toString('hex');
    const changed = this.db.run(
      `UPDATE factory_runs SET lease_id = ?, runner_id = ?, lease_expires_at = ?
       WHERE id = ? AND ended_at IS NULL AND (lease_id IS NULL OR lease_expires_at <= ?)`,
      leaseId,
      runnerId,
      this.now() + factoryLeaseMs,
      runId,
      this.now(),
    ).changes;
    if (changed === 0) return null;
    const row = this.requireRow(runId);
    return {
      leaseId,
      run: toFactoryRun(row),
      sessions: this.sessions(row.fork_id),
      credentials: this.chats.fork(row.fork_id).network.credentials,
      stopRequested: row.stop_requested !== null,
    };
  }

  heartbeat(runId: string, leaseId: string) {
    const row = this.requireLease(runId, leaseId);
    this.db.run(
      'UPDATE factory_runs SET lease_expires_at = ? WHERE id = ?',
      this.now() + factoryLeaseMs,
      runId,
    );
    return { stop: row.stop_requested };
  }

  // A runner that claimed a run it has no room for gives it back for the next claim.
  release(runId: string, leaseId: string) {
    this.requireLease(runId, leaseId);
    this.db.run(
      'UPDATE factory_runs SET lease_id = NULL, runner_id = NULL, lease_expires_at = NULL WHERE id = ?',
      runId,
    );
    this.wake();
  }

  recordSession(runId: string, leaseId: string, role: FactoryPhaseRole, sessionId: string) {
    const row = this.requireLease(runId, leaseId);
    this.db.run(
      `INSERT INTO factory_sessions (fork_id, role, session_id) VALUES (?, ?, ?)
       ON CONFLICT (fork_id, role) DO UPDATE SET session_id = excluded.session_id`,
      row.fork_id,
      role,
      sessionId,
    );
  }

  // What the runner saw a phase do. A run that ends here adds its end message to the fork.
  report(runId: string, leaseId: string, event: FactoryEvent) {
    this.requireLease(runId, leaseId);
    return this.applyEvent(runId, event);
  }

  // The fork's gate question, answered by the runner on the host, which holds the review
  // credential. Only the newest run counts, and only once it is Done.
  async requestGate(
    forkId: string,
    pullRequest: number,
    repoPath: string,
    options: { waitMs?: number; signal?: AbortSignal } = {},
  ): Promise<GateVerdict> {
    const fork = this.chats.requireWritableFork(forkId);
    const run = this.latestRun(forkId);
    if (!run) return { posted: false, reason: 'This fork has no factory run.' };
    if (run.state !== 'done' || !run.progress.doneScan) {
      return this.recordGate(run.id, pullRequest, repoPath, {
        posted: false,
        reason: run.endedAt
          ? "The fork's newest factory run didn't end Done, so nothing it built passed the review."
          : 'The factory run is still active: wait for its end message.',
      });
    }
    const id = `gate_${newId()}`;
    const request: GateRequest = {
      id,
      forkId,
      explorationId: fork.exploration_id,
      pullRequest,
      repoPath,
      doneScan: run.progress.doneScan,
    };
    return new Promise<GateVerdict>((resolve) => {
      const finish = (verdict: GateVerdict) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.gates.delete(id);
        resolve(this.recordGate(run.id, pullRequest, repoPath, verdict));
      };
      const onAbort = () => finish({ posted: false, reason: 'The call was cancelled.' });
      const timer = setTimeout(
        () =>
          finish({
            posted: false,
            reason: 'The runner gave no verdict in time. Check that it runs, then try again.',
          }),
        options.waitMs ?? gateWaitMs,
      );
      options.signal?.addEventListener('abort', onAbort);
      this.gates.set(id, { request, claimed: false, settle: finish });
      this.wake();
    });
  }

  claimGate() {
    for (const gate of this.gates.values()) {
      if (gate.claimed) continue;
      gate.claimed = true;
      return gate.request;
    }
    return null;
  }

  settleGate(gateId: string, verdict: GateVerdict) {
    const gate = this.gates.get(gateId);
    if (!gate) throw new StoreError('not_found', 'The gate request is gone.');
    gate.settle(verdict);
  }

  // Resolves with the first non-null result of `check`, now or after a change here, or null after
  // `waitMs`.
  waitFor<Result>(check: () => Result | null, waitMs: number, signal?: AbortSignal) {
    const immediate = check();
    if (immediate !== null) return Promise.resolve(immediate);
    return new Promise<Result | null>((resolve) => {
      let finished = false;
      const finish = (result: Result | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.listeners.delete(listener);
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const listener = () => {
        if (finished) return;
        const result = check();
        if (result !== null) finish(result);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), waitMs);
      this.listeners.add(listener);
      // Deferred, so the check sees a fork's change after every subscriber has handled it.
      const unsubscribe = this.bus.subscribe(() => queueMicrotask(listener));
      signal?.addEventListener('abort', onAbort);
    });
  }

  private applyEvent(runId: string, event: FactoryEvent) {
    const run = toFactoryRun(this.requireRow(runId));
    let step;
    try {
      step = nextFactoryStep(run, event);
    } catch (error) {
      if (error instanceof FactoryTransitionError) throw new StoreError('invalid', error.message);
      throw error;
    }
    const ended = !isActiveFactoryState(step.state);
    const now = this.now();
    this.db.run(
      `UPDATE factory_runs SET state = ?, round = ?, stop_reason = ?, progress = ?, updated_at = ?,
         ended_at = ?, stop_requested = CASE WHEN ? THEN NULL ELSE stop_requested END,
         lease_id = CASE WHEN ? THEN NULL ELSE lease_id END
       WHERE id = ?`,
      step.state,
      step.round,
      step.stopReason,
      JSON.stringify(step.progress),
      now,
      ended ? now : null,
      ended ? 1 : 0,
      ended ? 1 : 0,
      runId,
    );
    const updated = this.requireRun(runId);
    if (ended) {
      // A phase still open when its run ends, as one a stop cut off, ends with it.
      this.closeOpenPhases(
        runId,
        updated.stopReason === 'cancelled' ? 'cancelled' : 'failed',
        updated.progress.stopDetail ?? 'The run ended while the phase ran.',
      );
    }
    this.publishRun(updated);
    if (ended) {
      this.chats.addFactoryMessage(
        updated.forkId,
        endMessage(updated, this.activeRun(updated.forkId) !== null),
      );
      // The fork's container, read-only during the run, gives way to a writable one.
      this.forks.restart(updated.forkId);
    }
    this.wake();
    return updated;
  }

  // A fork's runs, newest first, as its list of runs shows them.
  runsOf(forkId: string) {
    this.chats.fork(forkId);
    return this.db
      .all<FactoryRunRow>(
        'SELECT * FROM factory_runs WHERE fork_id = ? ORDER BY created_at DESC, rowid DESC',
        forkId,
      )
      .map((row) => factoryRunSummary(toFactoryRun(row)));
  }

  // The chat's runs still going, oldest first, so its board counts their forks as working while
  // the forks' own turns have ended.
  activeRunsOf(explorationId: string) {
    if (!this.chats.hasExploration(explorationId)) {
      throw new StoreError('not_found', `Exploration ${explorationId} does not exist.`);
    }
    return this.db
      .all<FactoryRunRow>(
        `SELECT * FROM factory_runs
         WHERE exploration_id = ? AND state IN ('building', 'reviewing', 'fixing')
         ORDER BY created_at, rowid`,
        explorationId,
      )
      .map((row) => factoryRunSummary(toFactoryRun(row)));
  }

  runDetail(runId: string): FactoryRunDetail {
    const row = this.requireRow(runId);
    return {
      run: toFactoryRun(row),
      phases: this.db
        .all<ShownFactoryPhaseRow>(
          `SELECT ${shownPhaseColumns} FROM factory_phases WHERE run_id = ? ORDER BY started_at, rowid`,
          runId,
        )
        .map(toFactoryPhase),
      phaseHistory: row.phase_history === 1,
      gates: JSON.parse(row.gates) as GateRecord[],
    };
  }

  // The runner starts the phase the run's state calls for. One the previous runner left open, cut
  // off by its stop, ends as interrupted: this one runs it again.
  startPhase(
    runId: string,
    leaseId: string,
    input: {
      role: FactoryPhaseRole;
      model: string;
      effort: string | null;
      message: string;
      inputScan: PhaseScan;
    },
  ) {
    const run = toFactoryRun(this.requireLease(runId, leaseId));
    if (!isActiveFactoryState(run.state) || awaitsDoneScan(run) || !run.progress.startScan) {
      throw new StoreError('invalid', `No phase runs while the run is ${run.state}.`);
    }
    if (phaseOf(run.state) !== input.role) {
      throw new StoreError(
        'invalid',
        `The ${input.role} doesn't run while the run is ${run.state}.`,
      );
    }
    const id = `phase_${newId()}`;
    this.db.transaction(() => {
      this.closeOpenPhases(runId, 'interrupted', 'The runner stopped before the phase ended.');
      this.db.run(
        `INSERT INTO factory_phases (id, run_id, role, state, round, model, effort, message,
           input_scan, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        runId,
        input.role,
        run.state,
        run.round,
        input.model,
        input.effort,
        input.message,
        JSON.stringify(input.inputScan),
        this.now(),
      );
    });
    return this.publishPhase(id, run.explorationId);
  }

  endPhase(
    runId: string,
    leaseId: string,
    phaseId: string,
    end: {
      outcome: FactoryPhaseOutcome;
      failure: string | null;
      exit: ContainerExit | null;
      hostSlept: boolean;
      report: BuilderReport | ReviewerReport | null;
      afterScan: PhaseScan | null;
    },
  ) {
    const run = this.requireLease(runId, leaseId);
    const phase = this.requirePhaseRow(runId, phaseId);
    if (phase.ended_at !== null) throw new StoreError('invalid', 'The phase has already ended.');
    if (end.report && 'verdict' in end.report !== (phase.role === 'reviewer')) {
      throw new StoreError('invalid', `That isn't a ${phase.role}'s report.`);
    }
    if (end.outcome === 'answered' && !end.report) {
      throw new StoreError('invalid', 'A phase that answered needs its report.');
    }
    const builderAnswer = end.outcome === 'answered' && phase.role === 'builder';
    this.db.run(
      `UPDATE factory_phases SET ended_at = ?, outcome = ?, failure = ?, exit = ?, host_slept = ?,
         report = ?, after_scan = ?
       WHERE id = ?`,
      this.now(),
      end.outcome,
      end.outcome === 'answered' ? null : end.failure,
      end.outcome === 'answered' || !end.exit ? null : JSON.stringify(end.exit),
      end.hostSlept ? 1 : 0,
      end.report ? JSON.stringify(end.report) : null,
      builderAnswer && end.afterScan ? JSON.stringify(end.afterScan) : null,
      phaseId,
    );
    return this.publishPhase(phaseId, run.exploration_id);
  }

  // The runner goes on with an open phase in its session once, after its container stopped without
  // answering: the phase keeps why, and its transcript a marker where it went on.
  resumePhase(runId: string, leaseId: string, phaseId: string, reason: string) {
    const run = this.requireLease(runId, leaseId);
    const phase = this.requirePhaseRow(runId, phaseId);
    if (phase.ended_at !== null) throw new StoreError('invalid', 'The phase has already ended.');
    if (phase.resumed_after !== null) {
      throw new StoreError('invalid', 'The phase was already resumed once.');
    }
    this.db.run('UPDATE factory_phases SET resumed_after = ? WHERE id = ?', reason, phaseId);
    this.addTranscript(runId, leaseId, phaseId, [
      {
        kind: 'resumed',
        toolName: null,
        stepId: null,
        text: `Resumed after: ${reason}`,
        truncated: false,
      },
    ]);
    return this.publishPhase(phaseId, run.exploration_id);
  }

  // Adds what the phase did, each entry cut to its cap, until the phase's transcript is full;
  // later entries are dropped and the phase marked as truncated.
  addTranscript(runId: string, leaseId: string, phaseId: string, entries: NewTranscriptEntry[]) {
    const run = this.requireLease(runId, leaseId);
    const phase = this.requirePhaseRow(runId, phaseId);
    let count = phase.transcript_entries;
    let length = phase.transcript_length;
    let truncated = phase.transcript_truncated === 1;
    const now = this.now();
    const ids: number[] = [];
    this.db.transaction(() => {
      for (const entry of entries) {
        const capped = cappedEntry(entry);
        if (count >= transcriptMaxEntries || length + capped.text.length > transcriptMaxLength) {
          truncated = true;
          break;
        }
        const inserted = this.db.run(
          `INSERT INTO factory_transcript_entries (phase_id, kind, tool_name, step_id, text,
             truncated, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          phaseId,
          capped.kind,
          capped.toolName,
          capped.stepId,
          capped.text,
          capped.truncated || entry.truncated ? 1 : 0,
          now,
        );
        ids.push(Number(inserted.lastInsertRowid));
        count += 1;
        length += capped.text.length;
      }
      this.db.run(
        `UPDATE factory_phases SET transcript_entries = ?, transcript_length = ?,
           transcript_truncated = ?
         WHERE id = ?`,
        count,
        length,
        truncated ? 1 : 0,
        phaseId,
      );
    });
    const added = ids.map((id) =>
      toTranscriptEntry(
        this.db.get<TranscriptEntryRow>(
          'SELECT * FROM factory_transcript_entries WHERE id = ?',
          id,
        )!,
        runId,
      ),
    );
    if (added.length > 0) {
      this.bus.publish(run.exploration_id, {
        type: 'factory-transcript.added',
        phaseId,
        runId,
        entries: added,
      });
    }
    if (truncated && phase.transcript_truncated === 0)
      this.publishPhase(phaseId, run.exploration_id);
    return { added: added.length };
  }

  // A phase's transcript in order, `limit` entries at a time after the entry `after`.
  transcript(phaseId: string, after: number, limit: number): TranscriptPage {
    const phase = this.db.get<FactoryPhaseRow>(
      'SELECT * FROM factory_phases WHERE id = ?',
      phaseId,
    );
    if (!phase) throw new StoreError('not_found', `Factory phase ${phaseId} not found.`);
    const rows = this.db.all<TranscriptEntryRow>(
      `SELECT * FROM factory_transcript_entries WHERE phase_id = ? AND id > ? ORDER BY id LIMIT ?`,
      phaseId,
      after,
      limit + 1,
    );
    const entries = rows.slice(0, limit).map((row) => toTranscriptEntry(row, phase.run_id));
    return { entries, nextAfter: rows.length > limit ? entries.at(-1)!.id : null };
  }

  private recordGate(runId: string, pullRequest: number, repoPath: string, verdict: GateVerdict) {
    const row = this.requireRow(runId);
    const gates = JSON.parse(row.gates) as GateRecord[];
    gates.push({ pullRequest, repoPath, verdict, decidedAt: this.now() });
    this.db.run('UPDATE factory_runs SET gates = ? WHERE id = ?', JSON.stringify(gates), runId);
    this.publishRun(toFactoryRun(row));
    return verdict;
  }

  private closeOpenPhases(runId: string, outcome: FactoryPhaseOutcome, failure: string) {
    const open = this.db.all<FactoryPhaseRow>(
      'SELECT * FROM factory_phases WHERE run_id = ? AND ended_at IS NULL',
      runId,
    );
    for (const phase of open) {
      this.db.run(
        'UPDATE factory_phases SET ended_at = ?, outcome = ?, failure = ? WHERE id = ?',
        this.now(),
        outcome,
        failure,
        phase.id,
      );
      this.publishPhase(phase.id, this.requireRow(runId).exploration_id);
    }
  }

  private requirePhaseRow(runId: string, phaseId: string) {
    const row = this.db.get<FactoryPhaseRow>(
      'SELECT * FROM factory_phases WHERE id = ? AND run_id = ?',
      phaseId,
      runId,
    );
    if (!row) throw new StoreError('not_found', `Factory phase ${phaseId} not found.`);
    return row;
  }

  private publishPhase(phaseId: string, explorationId: string) {
    const phase = toFactoryPhase(
      this.db.get<ShownFactoryPhaseRow>(
        `SELECT ${shownPhaseColumns} FROM factory_phases WHERE id = ?`,
        phaseId,
      )!,
    );
    this.bus.publish(explorationId, { type: 'factory-phase.updated', phase });
    return phase;
  }

  private publishRun(run: FactoryRun) {
    this.bus.publish(run.explorationId, {
      type: 'factory-run.updated',
      run: factoryRunSummary(run),
    });
  }

  private sessions(forkId: string) {
    const rows = this.db.all<{ role: FactoryPhaseRole; session_id: string }>(
      'SELECT role, session_id FROM factory_sessions WHERE fork_id = ?',
      forkId,
    );
    return Object.fromEntries(
      rows.map((row) => [row.role, row.session_id]),
    ) as FactoryLease['sessions'];
  }

  private wake() {
    for (const listener of [...this.listeners]) listener();
  }

  private requireRow(runId: string) {
    const row = this.db.get<FactoryRunRow>('SELECT * FROM factory_runs WHERE id = ?', runId);
    if (!row) throw new StoreError('not_found', `Factory run ${runId} not found.`);
    return row;
  }

  private requireRun(runId: string) {
    return toFactoryRun(this.requireRow(runId));
  }

  private requireLease(runId: string, leaseId: string) {
    const row = this.requireRow(runId);
    if (row.lease_id !== leaseId || row.ended_at !== null) {
      throw new StoreError('stale_lease', 'This runner no longer holds the factory run.');
    }
    return row;
  }
}
