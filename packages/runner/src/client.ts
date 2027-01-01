import type { BackgroundTask } from '@chat-explorer/shared/types.js';
import type {
  Activity,
  ActivityKind,
  CodingCapacity,
  RunnerCapabilities,
} from '@chat-explorer/shared/types.js';
import {
  runnerIdHeader,
  runnerReplacedError,
  type BriefWrite,
  type Lease,
  type RunContext,
  type RunInput,
  type RunUsage,
  type SessionEntry,
} from '@chat-explorer/shared/protocol.js';

import type {
  BuilderReport,
  ContainerExit,
  FactoryEvent,
  FactoryLease,
  FactoryPhase,
  FactoryPhaseOutcome,
  FactoryPhaseRole,
  FactoryRun,
  GateRequest,
  GateVerdict,
  NewTranscriptEntry,
  PhaseScan,
  ReviewerReport,
} from '@chat-explorer/shared/factory.js';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class StaleLeaseError extends Error {}

// The backend works with another runner now, so this one has to stop.
export class RunnerReplacedError extends Error {}

export class RunnerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// The runner's side of the runner API: everything it tells the backend goes through here.
export class RunnerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly machineToken: string,
    private readonly runnerId: string,
    private readonly fetch: Fetch = globalThis.fetch,
  ) {}

  async claim(waitMs: number, signal?: AbortSignal) {
    const { lease } = await this.post<{ lease: Lease | null }>(
      '/api/runner/claim',
      { runnerId: this.runnerId, waitMs },
      signal,
    );
    return lease;
  }

  async noteTopics(waitMs: number, signal?: AbortSignal) {
    const { notes } = await this.post<{ notes: { noteId: string; description: string }[] }>(
      '/api/runner/note-topics',
      { waitMs },
      signal,
    );
    return notes;
  }

  async briefWrites(waitMs: number, signal?: AbortSignal) {
    const { writes } = await this.post<{ writes: BriefWrite[] }>(
      '/api/runner/brief-writes',
      { waitMs },
      signal,
    );
    return writes;
  }

  // The writer's reply for a fork's Brief as of `pointId`; null when writing it failed.
  briefWritten(forkId: string, pointId: string, text: string | null) {
    return this.post(`/api/runner/brief-writes/${forkId}`, { pointId, text });
  }

  setNoteTopic(noteId: string, topic: string) {
    return this.post(`/api/runner/notes/${noteId}/topic`, { topic });
  }

  heartbeat(lease: Lease) {
    return this.fork<{ stop: boolean }>(lease, 'heartbeat', {});
  }

  context(lease: Lease, resume: boolean) {
    return this.fork<RunContext>(lease, 'context', { resume });
  }

  // The Brief written as of `pointId` for the fork's new session; null when writing it failed.
  writtenBrief(lease: Lease, pointId: string, text: string | null) {
    return this.fork(lease, 'written-brief', { pointId, text });
  }

  // New messages of the fork, after `after`, the newest one the engine already has.
  input(lease: Lease, options: { waitMs: number; after: string | null }, signal?: AbortSignal) {
    return this.fork<RunInput>(
      lease,
      'input',
      { waitMs: options.waitMs, after: options.after ?? undefined },
      signal,
    );
  }

  startTurn(lease: Lease) {
    return this.fork(lease, 'turn/start', {});
  }

  // `briefAsk` is what to ask the engine at once, when the turn left the fork's Brief out of date.
  finishTurn(
    lease: Lease,
    upToMessageId: string,
    options: { more?: boolean; askedBrief?: boolean; sessionEntry?: SessionEntry } = {},
  ) {
    return this.fork<{ briefAsk: string | null }>(lease, 'turn/finish', {
      upToMessageId,
      ...options,
    });
  }

  // `seenUpTo` is the newest message handed to the engine, where a reply that posts nothing keeps
  // its Brief.
  // `briefOnly` marks the reply to the Brief ask: the daemon keeps its Brief and posts nothing.
  answer(lease: Lease, content: string, seenUpTo: string, briefOnly = false) {
    return this.fork(lease, 'answer', { content, seenUpTo, briefOnly });
  }

  activity(lease: Lease, activity: { afterMessageId: string; kind: ActivityKind; text: string }) {
    return this.fork<Activity>(lease, 'activity', activity);
  }

  // What a tool step's call returned.
  activityResult(lease: Lease, activityId: string, text: string) {
    return this.fork<Activity>(lease, `activity/${activityId}/result`, { text });
  }

  session(lease: Lease, sessionId: string) {
    return this.fork(lease, 'session', { sessionId });
  }

  // The fork's session can't be resumed as the lease asked, copied or cut: the lease goes back, and
  // the fork's next run starts a new session.
  sessionUnusable(lease: Lease, reason: string) {
    return this.fork(lease, 'session-unusable', { reason });
  }

  // The workspace the lease asked to copy is copied, or failed to be with `error`. `pending`: the
  // fork has something to answer, or the lease goes back.
  workspaceCopied(lease: Lease, error: string | null) {
    return this.fork<{ pending: boolean }>(lease, 'workspace-copied', { error });
  }

  workspaceSize(lease: Lease, bytes: number) {
    return this.fork(lease, 'workspace-size', { bytes });
  }

  // The engine's background tasks still running, all of them, each time the set changes.
  backgroundTasks(lease: Lease, tasks: BackgroundTask[]) {
    return this.fork(lease, 'background-tasks', { tasks });
  }

  usage(lease: Lease, usage: RunUsage) {
    return this.fork(lease, 'usage', usage);
  }

  waiting(lease: Lease, until: string) {
    return this.fork(lease, 'waiting', { until });
  }

  waitingForMemory(lease: Lease, reason: string) {
    return this.fork(lease, 'waiting-memory', { reason });
  }

  capacity(capacity: CodingCapacity | null) {
    return this.post('/api/runner/capacity', { capacity });
  }

  capabilities(capabilities: RunnerCapabilities) {
    return this.post('/api/runner/capabilities', { capabilities });
  }

  release(lease: Lease) {
    return this.fork(lease, 'release', {});
  }

  stopped(lease: Lease, upToMessageId: string | null) {
    return this.fork(lease, 'stopped', { upToMessageId });
  }

  fail(lease: Lease, reason: string) {
    return this.fork(lease, 'fail', { reason });
  }

  async claimFactoryRun(waitMs: number, signal?: AbortSignal) {
    const { lease } = await this.post<{ lease: FactoryLease | null }>(
      '/api/runner/factory/claim',
      { runnerId: this.runnerId, waitMs },
      signal,
    );
    return lease;
  }

  releaseFactoryRun(runId: string, leaseId: string) {
    return this.post(`/api/runner/factory/${runId}/release`, { leaseId });
  }

  // `stop` is the reason the fork gave stop_factory, or null.
  factoryHeartbeat(runId: string, leaseId: string) {
    return this.post<{ stop: string | null }>(`/api/runner/factory/${runId}/heartbeat`, {
      leaseId,
    });
  }

  factorySession(runId: string, leaseId: string, role: FactoryPhaseRole, sessionId: string) {
    return this.post(`/api/runner/factory/${runId}/session`, { leaseId, role, sessionId });
  }

  async factoryReport(runId: string, leaseId: string, event: FactoryEvent) {
    const { run } = await this.post<{ run: FactoryRun }>(`/api/runner/factory/${runId}/report`, {
      leaseId,
      event,
    });
    return run;
  }

  factoryPhaseStart(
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
    return this.post<FactoryPhase>(`/api/runner/factory/${runId}/phases`, { leaseId, ...input });
  }

  factoryPhaseEnd(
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
    return this.post<FactoryPhase>(`/api/runner/factory/${runId}/phases/${phaseId}/end`, {
      leaseId,
      ...end,
    });
  }

  // The phase goes on in its session after its container stopped, for `reason`.
  factoryPhaseResume(runId: string, leaseId: string, phaseId: string, reason: string) {
    return this.post<FactoryPhase>(`/api/runner/factory/${runId}/phases/${phaseId}/resume`, {
      leaseId,
      reason,
    });
  }

  factoryTranscript(
    runId: string,
    leaseId: string,
    phaseId: string,
    entries: NewTranscriptEntry[],
  ) {
    return this.post(`/api/runner/factory/${runId}/phases/${phaseId}/transcript`, {
      leaseId,
      entries,
    });
  }

  async claimGate(waitMs: number, signal?: AbortSignal) {
    const { gate } = await this.post<{ gate: GateRequest | null }>(
      '/api/runner/gates/claim',
      { waitMs },
      signal,
    );
    return gate;
  }

  gateVerdict(gateId: string, verdict: GateVerdict) {
    return this.post(`/api/runner/gates/${gateId}/verdict`, { verdict });
  }

  private fork<Result = unknown>(
    lease: Lease,
    path: string,
    body: object,
    signal?: AbortSignal,
  ): Promise<Result> {
    return this.post<Result>(
      `/api/runner/forks/${lease.forkId}/${path}`,
      { leaseId: lease.leaseId, ...body },
      signal,
    );
  }

  private async post<Result>(path: string, body: object, signal?: AbortSignal): Promise<Result> {
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.machineToken}`,
        [runnerIdHeader]: this.runnerId,
      },
      body: JSON.stringify(body),
      signal,
    });
    const payload = (await response.json()) as { error?: string; message?: string };
    if (response.ok) return payload as Result;
    if (payload.error === 'stale_lease') throw new StaleLeaseError(payload.message);
    if (payload.error === runnerReplacedError) throw new RunnerReplacedError(payload.message);
    throw new RunnerApiError(
      response.status,
      payload.message ?? `Request failed: ${response.status}`,
    );
  }
}
