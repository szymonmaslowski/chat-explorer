// The factory: a coding fork hands a task to two bare agents, a Builder and a Reviewer, that take
// turns on its workspace until the Reviewer has nothing left open. The runner drives a run through
// these states and the daemon stores them, so a restart of either resumes it.

// How many reviews a run gets before it stops with what is still open.
export const factoryRoundLimit = 5;

// Idle is no active run at all; Done and Stopped are where a run ends, and the fork's next turn
// finds it idle again.
export const factoryStates = ['building', 'reviewing', 'fixing', 'done', 'stopped'] as const;
export type FactoryState = (typeof factoryStates)[number];
export type ActiveFactoryState = Extract<FactoryState, 'building' | 'reviewing' | 'fixing'>;

export const factoryStopReasons = ['round_limit', 'failed', 'cancelled'] as const;
export type FactoryStopReason = (typeof factoryStopReasons)[number];

export const factoryPhaseRoles = ['builder', 'reviewer'] as const;
export type FactoryPhaseRole = (typeof factoryPhaseRoles)[number];

export const isActiveFactoryState = (state: FactoryState): state is ActiveFactoryState =>
  state === 'building' || state === 'reviewing' || state === 'fixing';

// Which phase runs in a state: the Builder builds and fixes, the Reviewer reviews.
export const phaseOf = (state: ActiveFactoryState): FactoryPhaseRole =>
  state === 'reviewing' ? 'reviewer' : 'builder';

export const findingSeverities = ['blocker', 'major', 'nit'] as const;
export type FindingSeverity = (typeof findingSeverities)[number];

export interface Finding {
  id: string;
  path: string;
  startLine: number | null;
  line: number | null;
  severity: FindingSeverity;
  body: string;
  suggestion: string;
}

export const findingAnswerStatuses = ['fixed', 'declined', 'question'] as const;
export type FindingAnswerStatus = (typeof findingAnswerStatuses)[number];

export interface FindingAnswer {
  findingId: string;
  status: FindingAnswerStatus;
  note: string;
}

export interface BuilderReport {
  summary: string;
  checks: string;
  answers: FindingAnswer[];
}

export interface ReviewerReport {
  verdict: 'approved' | 'changes_requested';
  summary: string;
  previous: { findingId: string; status: 'resolved' | 'open'; note: string }[];
  findings: Finding[];
}

// One git repository found in the workspace, by its path relative to the workspace.
export interface RepoScan {
  path: string;
  // Null for a repository with no commit yet.
  head: string | null;
  // The repository's start: its head at the run's start, or for a repository first seen later, the
  // newest commit a remote has; null when every commit is new. The whole run's diff starts where
  // its history meets HEAD's.
  base: string | null;
  // The checked-out branch, or null on a detached HEAD; absent from scans stored before it was
  // read. It only informs the Reviewer: the heads decide whether anything moved.
  branch?: string | null;
  // No uncommitted change, untracked files included, that its ignore rules don't exclude, and
  // every tracked file's content and mode exactly as committed, whatever the index flags say.
  clean: boolean;
  // A fingerprint of its uncommitted content when it isn't clean, so two scans of a dirty
  // repository compare equal only when nothing uncommitted moved; null when clean.
  uncommitted: string | null;
  // Its remotes' URLs as the scan read them, which the gate checks rather than the live config.
  remotes: string[];
}

// What a scan of the workspace found: its git repositories, and a snapshot of every file outside
// them in the runner's own shadow repository, which no container sees.
export interface WorkspaceScan {
  snapshot: string;
  repos: RepoScan[];
  // Repositories an earlier scan of the run had that are gone now, at their last head.
  removed: { path: string; head: string | null }[];
  takenAt: number;
}

// One file in a scan's index of changed files: the new side's changed line ranges, or none for a
// file listed by name only, such as a lockfile, a build or a binary.
export interface ScanChange {
  path: string;
  ranges: [number, number][];
  nameOnly: boolean;
  untracked: boolean;
}

// A repository as a phase saw it: where it stood, and its ranges and index of changed files.
export interface PhaseRepoScan {
  path: string;
  branch: string | null;
  head: string | null;
  base: string | null;
  // Where the whole run's and this round's diffs start; null where the scan gave none.
  diffFrom: string | null;
  roundFrom: string | null;
  clean: boolean;
  changes: ScanChange[];
  moreChanges: number;
}

// The scan a phase was based on, or the one taken after a Builder phase. A Builder's input is the
// run's last scan, which keeps no index, so its repositories have no ranges or changes.
export interface PhaseScan {
  repos: PhaseRepoScan[];
  outside: { changes: ScanChange[]; moreChanges: number };
  takenAt: number;
}

// How a phase ended: with a reply that parsed, failed (a reply that wasn't the JSON twice, an
// error, a phase that stopped making progress or whose container stopped), cancelled by the fork,
// or interrupted by the runner stopping, after which the next runner runs the phase again.
export const factoryPhaseOutcomes = ['answered', 'failed', 'cancelled', 'interrupted'] as const;
export type FactoryPhaseOutcome = (typeof factoryPhaseOutcomes)[number];

// What is known of a phase's container that stopped without answering: the exit code, null when
// there was none, and the last lines it wrote to its standard error; and from the container
// runtime, read before the container was removed, whether the kernel killed it for going over its
// memory limit, and the signal that stopped it.
export interface ContainerExit {
  code: number | null;
  stderrTail: string;
  outOfMemory: boolean;
  // Such as SIGKILL, or null.
  signal: string | null;
  // As the runner's config gives it, such as `6g`; null when not known.
  memoryLimit: string | null;
}

interface FactoryPhaseFields {
  id: string;
  runId: string;
  // The state the run was in, so a Builder phase is building or fixing.
  state: ActiveFactoryState;
  // The run's round as the phase started: how many reviews had started.
  round: number;
  model: string;
  // Null: phases have no effort setting yet.
  effort: string | null;
  // The exact message the phase was sent.
  message: string;
  inputScan: PhaseScan;
  startedAt: number;
  // Null while it runs.
  endedAt: number | null;
  outcome: FactoryPhaseOutcome | null;
  // Why it didn't answer, in words for a person, for any outcome but answered.
  failure: string | null;
  // The facts behind a failure whose container stopped without answering.
  exit: ContainerExit | null;
  // The runner's clock jumped during the phase, as when the computer slept.
  hostSlept: boolean;
  // Why its container stopped before it answered the first time, for a phase resumed once in its
  // session after that, as when the host slept; null for a phase never resumed.
  resumedAfter: string | null;
  // A Builder phase that answered: the scan taken after it.
  afterScan: PhaseScan | null;
  // Its transcript hit the cap, and later entries were dropped.
  transcriptTruncated: boolean;
  // How many steps its transcript shows, as of this record: every entry but a tool call's result.
  stepCount: number;
  // Rebuilt from the phase's session file by the factory backfill, for a run from before phases
  // were recorded, rather than reported by the runner as it ran. Such a record has no scans.
  backfilled: boolean;
}

export type FactoryPhase = FactoryPhaseFields &
  (
    | { role: 'builder'; report: BuilderReport | null }
    | { role: 'reviewer'; report: ReviewerReport | null }
  );

// What a phase did, as its engine reported it: its text, each tool call with a short summary of
// its input, and each tool call's result. A `resumed` entry marks where the phase went on in its
// session after its container stopped, with why it stopped.
export const transcriptEntryKinds = ['text', 'tool', 'tool-result', 'resumed'] as const;
export type TranscriptEntryKind = (typeof transcriptEntryKinds)[number];

// A long entry keeps its start and its end, where a test or build output has its counts and
// failures, with a mark of what was left out between: at most this long, mark included. And how
// many entries and characters a phase's transcript keeps.
export const transcriptEntryHeadLength = 1_024;
export const transcriptEntryTailLength = 3_072;
export const transcriptEntryMaxLength = transcriptEntryHeadLength + transcriptEntryTailLength + 64;
export const transcriptMaxEntries = 2_000;
export const transcriptMaxLength = 2_000_000;

export interface NewTranscriptEntry {
  kind: TranscriptEntryKind;
  // The tool's name, for a tool call.
  toolName: string | null;
  // The tool call a step and its result share, so a page shows each result under its step.
  stepId: string | null;
  text: string;
  // The text was cut to the entry's cap.
  truncated: boolean;
}

export interface TranscriptEntry extends NewTranscriptEntry {
  // Increasing within a phase, so a page reads on after the last one it has.
  id: number;
  // Rebuilt from the phase's session file, as its phase was.
  backfilled: boolean;
  phaseId: string;
  runId: string;
  createdAt: number;
}

export interface TranscriptPage {
  entries: TranscriptEntry[];
  // The id to read on after, or null when there was nothing more.
  nextAfter: number | null;
}

// A post_review_gate call's outcome, kept on the run so a page can link the pull request.
export interface GateRecord {
  pullRequest: number;
  repoPath: string;
  verdict: GateVerdict;
  decidedAt: number;
}

// A run as a fork's list of runs shows it.
export interface FactoryRunSummary {
  id: string;
  forkId: string;
  // The task's first line.
  title: string;
  state: FactoryState;
  stopReason: FactoryStopReason | null;
  stopDetail: string | null;
  round: number;
  active: boolean;
  createdAt: number;
  endedAt: number | null;
}

// One run with its phases in the order they started. A run from before phases were recorded has
// none, and `phaseHistory` false: its `progress` holds only what its newest phases left.
export interface FactoryRunDetail {
  run: FactoryRun;
  phases: FactoryPhase[];
  phaseHistory: boolean;
  gates: GateRecord[];
}

export const factoryRunSummary = (run: FactoryRun): FactoryRunSummary => ({
  id: run.id,
  forkId: run.forkId,
  title: run.task.split('\n')[0]!.trim(),
  state: run.state,
  stopReason: run.stopReason,
  stopDetail: run.progress.stopDetail,
  round: run.round,
  active: isActiveFactoryState(run.state),
  createdAt: run.createdAt,
  endedAt: run.endedAt,
});

// Cuts a transcript's text to its start and end, with a mark of what was left out between. A text
// already cut stays as it is.
export function cappedText(text: string) {
  if (text.length <= transcriptEntryMaxLength) return { text, truncated: false };
  const leftOut = text.length - transcriptEntryHeadLength - transcriptEntryTailLength;
  return {
    text: `${text.slice(0, transcriptEntryHeadLength)}\n\n[… ${leftOut} characters left out …]\n\n${text.slice(-transcriptEntryTailLength)}`,
    truncated: true,
  };
}

export function cappedEntry(entry: Omit<NewTranscriptEntry, 'truncated'>): NewTranscriptEntry {
  return { ...entry, ...cappedText(entry.text) };
}

// The Reviewer's findings still open, with the Builder's answers once it has given them.
export interface OpenFinding extends Finding {
  answer: FindingAnswer | null;
}

export interface FactoryProgress {
  startScan: WorkspaceScan | null;
  // After the newest Builder phase.
  builtScan: WorkspaceScan | null;
  // What the newest review saw, so the next one reads only what changed since.
  reviewedScan: WorkspaceScan | null;
  // Taken once the Reviewer approves: the state the gate may let through.
  doneScan: WorkspaceScan | null;
  builderReport: BuilderReport | null;
  reviewSummary: string | null;
  findings: OpenFinding[];
  // The newest review approved, and the run waits for its Done scan.
  approved: boolean;
  // Set when the run stopped for a reason worth more than its code, such as a failure's message.
  stopDetail: string | null;
}

export const emptyFactoryProgress: FactoryProgress = {
  startScan: null,
  builtScan: null,
  reviewedScan: null,
  doneScan: null,
  builderReport: null,
  reviewSummary: null,
  findings: [],
  approved: false,
  stopDetail: null,
};

export interface FactoryRun {
  id: string;
  forkId: string;
  explorationId: string;
  task: string;
  state: FactoryState;
  // How many reviews have started.
  round: number;
  stopReason: FactoryStopReason | null;
  progress: FactoryProgress;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

// What the runner gets when it claims a run: the run, and the fork's phase sessions to resume.
export interface FactoryLease {
  leaseId: string;
  run: FactoryRun;
  sessions: Partial<Record<FactoryPhaseRole, string>>;
  // The credentials the fork picked, by name: the runner gives the Builder its signing key.
  credentials: string[];
  // The fork asked to stop it while no runner held it.
  stopRequested: boolean;
}

// The gate's question to the runner: may this pull request carry the review's pass?
export interface GateRequest {
  id: string;
  forkId: string;
  explorationId: string;
  pullRequest: number;
  repoPath: string;
  // The state the newest run of the fork reached Done with.
  doneScan: WorkspaceScan;
}

export type GateVerdict =
  { posted: true; sha: string; repository: string } | { posted: false; reason: string };

const resolvedIds = (report: ReviewerReport) =>
  new Set(
    report.previous
      .filter((previous) => previous.status === 'resolved')
      .map((previous) => previous.findingId),
  );

// The findings that stay open after a review: every earlier one it didn't mark resolved, an
// earlier one it forgot to mention included, and its new ones.
export function openAfterReview(before: OpenFinding[], report: ReviewerReport): OpenFinding[] {
  const resolved = resolvedIds(report);
  const keptFromBefore = before.filter((finding) => !resolved.has(finding.id));
  const known = new Set(keptFromBefore.map((finding) => finding.id));
  const fresh = report.findings
    .filter((finding) => !known.has(finding.id))
    .map((finding) => ({ ...finding, answer: null }));
  // An earlier finding kept open waits for the Builder's next answer.
  return [...keptFromBefore.map((finding) => ({ ...finding, answer: null })), ...fresh];
}

// A review approves only with nothing open: an "approved" that leaves findings open, new or old,
// counts as changes requested.
export const reviewApproves = (report: ReviewerReport, before: OpenFinding[]) =>
  report.verdict === 'approved' && openAfterReview(before, report).length === 0;

export type FactoryEvent =
  | { type: 'start-scanned'; scan: WorkspaceScan }
  | { type: 'built'; report: BuilderReport; scan: WorkspaceScan }
  | { type: 'reviewed'; report: ReviewerReport }
  | { type: 'done-scanned'; scan: WorkspaceScan }
  | { type: 'stop'; reason: FactoryStopReason; detail?: string };

// What differs between two scans of the workspace, in a few words, or null when nothing does:
// the repositories, their heads, remotes and cleanliness, and the files outside them.
export function scanDifference(before: WorkspaceScan, after: WorkspaceScan) {
  const differences: string[] = [];
  const paths = new Set([...before.repos, ...after.repos].map((repo) => repo.path));
  for (const path of [...paths].sort()) {
    const was = before.repos.find((repo) => repo.path === path);
    const now = after.repos.find((repo) => repo.path === path);
    if (!was) differences.push(`${path} appeared`);
    else if (!now) differences.push(`${path} is gone`);
    else if (was.head !== now.head) differences.push(`${path} moved to ${now.head ?? 'no commit'}`);
    else if (was.clean !== now.clean)
      differences.push(`${path} is ${now.clean ? 'clean' : 'not clean'} now`);
    else if (was.uncommitted !== now.uncommitted) {
      differences.push(`${path}'s uncommitted changes changed`);
    } else if (JSON.stringify(was.remotes) !== JSON.stringify(now.remotes)) {
      differences.push(`${path} has other remotes`);
    }
  }
  if (before.snapshot !== after.snapshot) differences.push('files outside any repository changed');
  return differences.length > 0 ? differences.join(', ') : null;
}

export type FactoryStep = Pick<FactoryRun, 'state' | 'round' | 'stopReason' | 'progress'>;

export class FactoryTransitionError extends Error {}

// The one place a run moves: from its state, on what a phase reported. A review that approves
// waits in `reviewing` for the Done scan, so Done always carries the state it was reached with.
export function nextFactoryStep(run: FactoryStep, event: FactoryEvent): FactoryStep {
  const { state, round, progress } = run;
  if (!isActiveFactoryState(state)) {
    throw new FactoryTransitionError(`A run that is ${state} doesn't move any more.`);
  }
  if (event.type === 'stop') {
    return {
      state: 'stopped',
      round,
      stopReason: event.reason,
      progress: { ...progress, stopDetail: event.detail ?? null },
    };
  }
  if (event.type === 'start-scanned') {
    if (state !== 'building' || progress.startScan !== null) {
      throw new FactoryTransitionError('Only a run about to build takes its start scan.');
    }
    return { state, round, stopReason: null, progress: { ...progress, startScan: event.scan } };
  }
  if (event.type === 'built') {
    if (phaseOf(state) !== 'builder') {
      throw new FactoryTransitionError(`The Builder reported while the run is ${state}.`);
    }
    if (progress.startScan === null) {
      throw new FactoryTransitionError('The Builder reported before the start scan.');
    }
    const answers = new Map(event.report.answers.map((answer) => [answer.findingId, answer]));
    return {
      state: 'reviewing',
      round: round + 1,
      stopReason: null,
      progress: {
        ...progress,
        builtScan: event.scan,
        builderReport: event.report,
        approved: false,
        findings: progress.findings.map((finding) => ({
          ...finding,
          answer: answers.get(finding.id) ?? null,
        })),
      },
    };
  }
  if (state !== 'reviewing') {
    throw new FactoryTransitionError(`A review result came while the run is ${state}.`);
  }
  if (event.type === 'done-scanned') {
    if (!progress.approved) {
      throw new FactoryTransitionError('The run has no approving review to be done with.');
    }
    // Done means exactly what the review saw: anything that moved since stops the run instead.
    const moved = progress.builtScan ? scanDifference(progress.builtScan, event.scan) : 'no scan';
    if (moved) {
      return {
        state: 'stopped',
        round,
        stopReason: 'failed',
        progress: {
          ...progress,
          stopDetail: `The workspace changed after the review approved it (${moved}), so nothing passed the review.`,
        },
      };
    }
    return {
      state: 'done',
      round,
      stopReason: null,
      progress: { ...progress, doneScan: event.scan },
    };
  }
  if (progress.approved) {
    throw new FactoryTransitionError('The run already has an approving review.');
  }
  const approves = reviewApproves(event.report, progress.findings);
  const reviewed = {
    ...progress,
    reviewedScan: progress.builtScan,
    reviewSummary: event.report.summary,
    approved: approves,
    findings: approves ? [] : openAfterReview(progress.findings, event.report),
  };
  if (approves) {
    return { state: 'reviewing', round, stopReason: null, progress: reviewed };
  }
  if (round >= factoryRoundLimit) {
    return { state: 'stopped', round, stopReason: 'round_limit', progress: reviewed };
  }
  return { state: 'fixing', round, stopReason: null, progress: reviewed };
}

// An approving review that still waits for its Done scan, as after a restart in between.
export const awaitsDoneScan = (run: FactoryStep) =>
  run.state === 'reviewing' && run.progress.approved;

const stateNames: Record<ActiveFactoryState, string> = {
  building: 'Building',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
};

// The one line every turn of a fork with an active run gets in its context.
export function factoryStatusLine(run: Pick<FactoryRun, 'state' | 'round'>) {
  if (!isActiveFactoryState(run.state)) return null;
  const where = run.state === 'building' ? '' : `, round ${run.round} of ${factoryRoundLimit}`;
  return `Factory: ${stateNames[run.state]}${where}. The workspace is read-only until it ends, or until you call stop_factory.`;
}
