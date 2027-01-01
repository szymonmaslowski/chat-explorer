import type {
  ActiveFactoryState,
  BuilderReport,
  ContainerExit,
  FactoryPhase,
  FactoryPhaseOutcome,
  FactoryPhaseRole,
  PhaseScan,
  ReviewerReport,
  TranscriptEntry,
  TranscriptEntryKind,
} from '@chat-explorer/shared/factory.js';

export interface FactoryPhaseRow {
  id: string;
  run_id: string;
  role: FactoryPhaseRole;
  state: ActiveFactoryState;
  round: number;
  model: string;
  effort: string | null;
  message: string;
  input_scan: string;
  started_at: number;
  ended_at: number | null;
  outcome: FactoryPhaseOutcome | null;
  failure: string | null;
  exit: string | null;
  host_slept: number;
  resumed_after: string | null;
  report: string | null;
  after_scan: string | null;
  transcript_entries: number;
  transcript_length: number;
  transcript_truncated: number;
  backfilled: number;
}

// A phase as a page reads it: with how many steps its transcript shows, every entry but a tool
// call's result, which shows under its call.
export type ShownFactoryPhaseRow = FactoryPhaseRow & { step_count: number };
export const shownPhaseColumns = `factory_phases.*, (SELECT COUNT(*) FROM factory_transcript_entries
  WHERE factory_transcript_entries.phase_id = factory_phases.id AND kind != 'tool-result') AS step_count`;

export interface TranscriptEntryRow {
  id: number;
  phase_id: string;
  kind: TranscriptEntryKind;
  tool_name: string | null;
  step_id: string | null;
  text: string;
  truncated: number;
  backfilled: number;
  created_at: number;
}

const parsed = <Value>(json: string | null) => (json === null ? null : (JSON.parse(json) as Value));

// An exit stored before the runtime's facts were read has none of them.
const exitOf = (json: string | null): ContainerExit | null => {
  const exit = parsed<Partial<ContainerExit>>(json);
  return exit
    ? { outOfMemory: false, signal: null, memoryLimit: null, code: null, stderrTail: '', ...exit }
    : null;
};

export function toFactoryPhase(row: ShownFactoryPhaseRow): FactoryPhase {
  const fields = {
    id: row.id,
    runId: row.run_id,
    state: row.state,
    round: row.round,
    model: row.model,
    effort: row.effort,
    message: row.message,
    inputScan: JSON.parse(row.input_scan) as PhaseScan,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome,
    failure: row.failure,
    exit: exitOf(row.exit),
    hostSlept: row.host_slept === 1,
    resumedAfter: row.resumed_after,
    afterScan: parsed<PhaseScan>(row.after_scan),
    transcriptTruncated: row.transcript_truncated === 1,
    stepCount: row.step_count,
    backfilled: row.backfilled === 1,
  };
  return row.role === 'builder'
    ? { ...fields, role: 'builder', report: parsed<BuilderReport>(row.report) }
    : { ...fields, role: 'reviewer', report: parsed<ReviewerReport>(row.report) };
}

export const toTranscriptEntry = (row: TranscriptEntryRow, runId: string): TranscriptEntry => ({
  id: row.id,
  phaseId: row.phase_id,
  runId,
  kind: row.kind,
  toolName: row.tool_name,
  stepId: row.step_id,
  text: row.text,
  truncated: row.truncated === 1,
  backfilled: row.backfilled === 1,
  createdAt: row.created_at,
});
