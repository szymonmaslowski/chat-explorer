import {
  cappedEntry,
  transcriptMaxEntries,
  transcriptMaxLength,
  type ActiveFactoryState,
  type BuilderReport,
  type FactoryPhaseOutcome,
  type FactoryPhaseRole,
  type NewTranscriptEntry,
  type PhaseScan,
  type ReviewerReport,
} from '@chat-explorer/shared/factory.js';
import type { Database } from '../db/database.js';
import { toFactoryRun, type FactoryRunRow } from './factory.js';
import { newId } from './ids.js';

// A phase of a run from before phases were recorded, as the factory backfill rebuilt it from the
// phase's session file.
export interface BackfilledPhase {
  role: FactoryPhaseRole;
  state: ActiveFactoryState;
  round: number;
  model: string;
  message: string;
  startedAt: number;
  endedAt: number;
  outcome: FactoryPhaseOutcome;
  failure: string | null;
  report: BuilderReport | ReviewerReport | null;
  transcript: (Omit<NewTranscriptEntry, 'truncated'> & { createdAt: number })[];
}

// The session file keeps no scan, so a rebuilt phase's input has none.
const noScan = (takenAt: number): PhaseScan => ({
  repos: [],
  outside: { changes: [], moreChanges: 0 },
  takenAt,
});

// Runs from before phases were recorded that have none yet, oldest first.
export function runsWithoutPhaseHistory(database: Database) {
  return database
    .all<FactoryRunRow>(
      `SELECT * FROM factory_runs
       WHERE phase_history = 0
         AND NOT EXISTS (SELECT 1 FROM factory_phases WHERE factory_phases.run_id = factory_runs.id)
       ORDER BY created_at, rowid`,
    )
    .map(toFactoryRun);
}

// Writes a run's rebuilt phases and their transcripts, marked as backfilled, in one transaction.
// A run that has phase records by then is left as it is, so a second backfill writes nothing.
// The run's own state and stop reason stay as stored.
export function writeBackfilledPhases(
  database: Database,
  runId: string,
  phases: BackfilledPhase[],
) {
  return database.transaction(() => {
    const existing = database.get<{ found: number }>(
      'SELECT 1 AS found FROM factory_phases WHERE run_id = ? LIMIT 1',
      runId,
    );
    if (existing) return false;
    for (const phase of phases) {
      const id = `phase_${newId()}`;
      let count = 0;
      let length = 0;
      let truncated = false;
      database.run(
        `INSERT INTO factory_phases (id, run_id, role, state, round, model, effort, message,
           input_scan, started_at, ended_at, outcome, failure, report, backfilled)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 1)`,
        id,
        runId,
        phase.role,
        phase.state,
        phase.round,
        phase.model,
        phase.message,
        JSON.stringify(noScan(phase.startedAt)),
        phase.startedAt,
        phase.endedAt,
        phase.outcome,
        phase.outcome === 'answered' ? null : phase.failure,
        phase.report ? JSON.stringify(phase.report) : null,
      );
      for (const entry of phase.transcript) {
        const capped = cappedEntry(entry);
        if (count >= transcriptMaxEntries || length + capped.text.length > transcriptMaxLength) {
          truncated = true;
          break;
        }
        database.run(
          `INSERT INTO factory_transcript_entries (phase_id, kind, tool_name, step_id, text,
             truncated, created_at, backfilled)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          id,
          capped.kind,
          capped.toolName,
          capped.stepId,
          capped.text,
          capped.truncated ? 1 : 0,
          entry.createdAt,
        );
        count += 1;
        length += capped.text.length;
      }
      database.run(
        `UPDATE factory_phases SET transcript_entries = ?, transcript_length = ?,
           transcript_truncated = ?
         WHERE id = ?`,
        count,
        length,
        truncated ? 1 : 0,
        id,
      );
    }
    if (phases.length > 0) {
      database.run('UPDATE factory_runs SET phase_history = 1 WHERE id = ?', runId);
    }
    return true;
  });
}
