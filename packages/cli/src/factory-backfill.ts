import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '@chat-explorer/backend/db/database.js';
import { migrations } from '@chat-explorer/backend/db/schema.js';
import {
  runsWithoutPhaseHistory,
  writeBackfilledPhases,
  type BackfilledPhase,
} from '@chat-explorer/backend/store/factory-backfill.js';
import { factoryFolders, type ClaudeEnginePaths } from '@chat-explorer/runner/claude-engine.js';
import { phaseModel } from '@chat-explorer/runner/factory/factory-worker.js';
import {
  parseBuilderReport,
  parseReviewerReport,
} from '@chat-explorer/runner/factory/phase-output.js';
import type { FactoryPhaseRole, FactoryRun } from '@chat-explorer/shared/factory.js';
import { toolSummary } from '@chat-explorer/shared/tool-summary.js';

// How far a session's events may stray outside a run's times, for clocks a little apart.
const toleranceMs = 10_000;

// The parts of a session file's events the backfill reads. Anything else in a line is ignored.
type SessionBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string | null; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string | null; text: string };

interface SessionEvent {
  id: string;
  at: number;
  role: 'user' | 'assistant';
  blocks: SessionBlock[];
}

type JsonObject = { [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((part) => isObject(part) && part.type === 'text' && typeof part.text === 'string')
          .map((part) => (part as { text: string }).text)
          .join('\n')
      : '';

function blocksOf(content: unknown): SessionBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): SessionBlock[] => {
    if (!isObject(block)) return [];
    if (block.type === 'text' && typeof block.text === 'string') {
      return [{ type: 'text', text: block.text }];
    }
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      return [
        {
          type: 'tool_use',
          id: typeof block.id === 'string' ? block.id : null,
          name: block.name,
          input: isObject(block.input) ? block.input : {},
        },
      ];
    }
    if (block.type === 'tool_result') {
      return [
        {
          type: 'tool_result',
          toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null,
          text: textOf(block.content),
        },
      ];
    }
    return [];
  });
}

// One line of a session file as an event, or null for a line it doesn't read: another type, a
// subagent's, or one without a time.
function eventOf(line: string, fallbackId: string): SessionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(parsed) || (parsed.type !== 'user' && parsed.type !== 'assistant')) return null;
  if (parsed.isSidechain === true) return null;
  const at = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : NaN;
  if (Number.isNaN(at) || !isObject(parsed.message)) return null;
  return {
    id: typeof parsed.uuid === 'string' ? parsed.uuid : fallbackId,
    at,
    role: parsed.type,
    blocks: blocksOf(parsed.message.content),
  };
}

function sessionFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sessionFiles(path);
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : [];
  });
}

// Every event of a phase's sessions in a folder, in time order. A resumed session can repeat
// earlier events in a new file, so each counts once, by its id.
export function readSessionEvents(folder: string) {
  const events = new Map<string, SessionEvent>();
  for (const file of sessionFiles(folder)) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        const event = eventOf(line, `${file}:${index}`);
        if (event && !events.has(event.id)) events.set(event.id, event);
      });
  }
  return [...events.values()].sort((first, second) => first.at - second.at);
}

// The state a runner's message opens a phase in, from how `builderMessage` and `reviewerMessage`
// begin, or null for any other user message, such as the retry after a reply that wasn't JSON.
function openedState(role: FactoryPhaseRole, text: string) {
  if (role === 'builder' && text.startsWith('# Task\n')) return 'building' as const;
  if (role === 'builder' && text.startsWith('# Review round ')) return 'fixing' as const;
  if (role === 'reviewer' && text.startsWith('# Review, round ')) return 'reviewing' as const;
  return null;
}

interface OpenPhase {
  role: FactoryPhaseRole;
  state: BackfilledPhase['state'];
  message: string;
  startedAt: number;
  lastAt: number;
  replies: { text: string; at: number }[];
  transcript: BackfilledPhase['transcript'];
}

function reportOf(role: FactoryPhaseRole, text: string) {
  try {
    return role === 'builder' ? parseBuilderReport(text) : parseReviewerReport(text);
  } catch {
    return null;
  }
}

// A phase ends at its last reply that parses. One with none ends at its last event, and the run's
// last phase takes the run's stop reason when it stopped failed or cancelled.
function closedPhase(open: OpenPhase, round: number, last: boolean, run: FactoryRun) {
  for (const reply of [...open.replies].reverse()) {
    const report = reportOf(open.role, reply.text);
    if (report) {
      return {
        ...open,
        round,
        model: phaseModel,
        endedAt: reply.at,
        outcome: 'answered' as const,
        failure: null,
        report,
      };
    }
  }
  const stopped = last && run.state === 'stopped' && run.stopReason !== 'round_limit';
  return {
    ...open,
    round,
    model: phaseModel,
    endedAt: open.lastAt,
    outcome:
      stopped && run.stopReason === 'cancelled' ? ('cancelled' as const) : ('failed' as const),
    failure: (stopped && run.progress.stopDetail) || 'No reply in the session file.',
    report: null,
  };
}

// A run's phases, rebuilt from its fork's two sessions cut to its times: each runner message opens
// one, the round comes from the order, and the events after it belong to it.
export function phasesOfRun(
  run: FactoryRun,
  sessions: Record<FactoryPhaseRole, SessionEvent[]>,
): BackfilledPhase[] {
  const from = run.createdAt - toleranceMs;
  const to = (run.endedAt ?? Number.POSITIVE_INFINITY) + toleranceMs;
  const events = (['builder', 'reviewer'] as const)
    .flatMap((role) => sessions[role].map((event) => ({ ...event, session: role })))
    .filter((event) => event.at >= from && event.at <= to)
    .sort((first, second) => first.at - second.at);
  const opened: OpenPhase[] = [];
  const current: Partial<Record<FactoryPhaseRole, OpenPhase>> = {};
  for (const event of events) {
    if (event.role === 'user') {
      const text = textOf(
        event.blocks.filter((block) => block.type === 'text').map((block) => block),
      );
      const state = openedState(event.session, text);
      if (state) {
        const phase: OpenPhase = {
          role: event.session,
          state,
          message: text,
          startedAt: event.at,
          lastAt: event.at,
          replies: [],
          transcript: [],
        };
        opened.push(phase);
        current[event.session] = phase;
        continue;
      }
    }
    const phase = current[event.session];
    if (!phase) continue;
    phase.lastAt = event.at;
    for (const block of event.blocks) {
      if (event.role === 'assistant' && block.type === 'text') {
        phase.transcript.push({
          kind: 'text',
          toolName: null,
          stepId: null,
          text: block.text,
          createdAt: event.at,
        });
      }
      if (event.role === 'assistant' && block.type === 'tool_use') {
        phase.transcript.push({
          kind: 'tool',
          toolName: block.name,
          stepId: block.id,
          text: toolSummary(block.name, block.input),
          createdAt: event.at,
        });
      }
      if (block.type === 'tool_result') {
        phase.transcript.push({
          kind: 'tool-result',
          toolName: null,
          stepId: block.toolUseId,
          text: block.text,
          createdAt: event.at,
        });
      }
    }
    if (event.role === 'assistant') {
      const text = textOf(event.blocks.filter((block) => block.type === 'text'));
      if (text.trim()) phase.replies.push({ text, at: event.at });
    }
  }
  let reviews = 0;
  return opened.map((phase, index) => {
    if (phase.role === 'reviewer') reviews += 1;
    const {
      replies: _replies,
      lastAt: _lastAt,
      ...closed
    } = closedPhase(phase, reviews, index === opened.length - 1, run);
    return closed;
  });
}

export interface BackfillPlan {
  run: FactoryRun;
  phases: BackfilledPhase[];
}

export interface BackfillReport {
  planned: BackfillPlan[];
  unmatched: { run: FactoryRun; reason: string }[];
  // Set with `apply`: the runs written, and the copy of the database made first.
  written: string[];
  backupPath: string | null;
}

export class BackfillRefusedError extends Error {}

const stamp = (time: number) => new Date(time).toISOString().replace(/[:.]/g, '-');

// Rebuilds the phases of factory runs from before phases were recorded, from each fork's Builder
// and Reviewer sessions on the host. Without `apply` it only reports what it would write. With it,
// it first copies the database into `backups/`, then writes each run in a transaction. It never
// migrates the database, which a running daemon may hold, and only reads the session files.
export function backfillFactoryRuns(options: {
  databasePath: string;
  // The data directory, whose `backups/` gets the copy.
  home: string;
  // The runner's engine paths, as `runnerEnginePaths` gives them, under which each fork's factory
  // sessions are.
  enginePaths: ClaudeEnginePaths;
  apply: boolean;
  now?: () => number;
}): BackfillReport {
  const { databasePath, home, enginePaths, apply } = options;
  const now = options.now ?? Date.now;
  if (!existsSync(databasePath)) throw new BackfillRefusedError(`No database at ${databasePath}.`);
  const probe = new DatabaseSync(databasePath, { readOnly: true });
  const { user_version: version } = probe.prepare('PRAGMA user_version').get() as {
    user_version: number;
  };
  probe.close();
  if (version !== migrations.length) {
    throw new BackfillRefusedError(
      `The database is at schema version ${version}, and this backfill needs ${migrations.length}. Start the daemon of this version once, so it migrates the database, then run the backfill again.`,
    );
  }
  const database = new Database(databasePath);
  try {
    const report: BackfillReport = { planned: [], unmatched: [], written: [], backupPath: null };
    for (const run of runsWithoutPhaseHistory(database)) {
      // Its history isn't final: the next runner resumes it and records its phases live.
      if (run.endedAt === null) {
        report.unmatched.push({
          run,
          reason: 'still active: run the backfill again once it has ended',
        });
        continue;
      }
      const folders = factoryFolders(enginePaths, run.forkId);
      const sessions = {
        builder: readSessionEvents(folders.builderSessions),
        reviewer: readSessionEvents(folders.reviewerSessions),
      };
      if (sessions.builder.length === 0 && sessions.reviewer.length === 0) {
        report.unmatched.push({ run, reason: 'its fork has no factory session files' });
        continue;
      }
      const phases = phasesOfRun(run, sessions);
      if (phases.length === 0) {
        const until = run.endedAt ? new Date(run.endedAt).toISOString() : 'now';
        report.unmatched.push({
          run,
          reason: `no runner message in its fork's session files between ${new Date(run.createdAt).toISOString()} and ${until}`,
        });
        continue;
      }
      report.planned.push({ run, phases });
    }
    if (!apply || report.planned.length === 0) return report;
    const backups = join(home, 'backups');
    mkdirSync(backups, { recursive: true });
    report.backupPath = join(backups, `chat-explorer-${stamp(now())}-before-factory-backfill.db`);
    database.run('VACUUM INTO ?', report.backupPath);
    for (const { run, phases } of report.planned) {
      if (writeBackfilledPhases(database, run.id, phases)) report.written.push(run.id);
    }
    return report;
  } finally {
    database.close();
  }
}

const time = (at: number) => new Date(at).toISOString();

// What the backfill did or would do, a run at a time, for the command to print.
export function describeBackfill(report: BackfillReport, applied: boolean) {
  const lines: string[] = [];
  for (const { run, phases } of report.planned) {
    const title = run.task.split('\n')[0]!.trim();
    const verb = !applied ? 'would get' : report.written.includes(run.id) ? 'got' : 'kept its own';
    lines.push(
      `${run.id} (${run.forkId}, ${run.state}) "${title}" ${verb} ${phases.length} phases:`,
    );
    for (const phase of phases) {
      const outcome =
        phase.outcome === 'answered' ? 'answered' : `${phase.outcome}: ${phase.failure}`;
      lines.push(
        `  ${phase.state} round ${phase.round}, ${time(phase.startedAt)} to ${time(phase.endedAt)}, ${phase.transcript.length} transcript entries, ${outcome}`,
      );
    }
  }
  for (const { run, reason } of report.unmatched) {
    lines.push(`${run.id} (${run.forkId}) not matched: ${reason}.`);
  }
  if (report.planned.length === 0 && report.unmatched.length === 0) {
    lines.push('No factory run is missing its phase records.');
  }
  if (report.backupPath) lines.push(`The database was copied to ${report.backupPath} first.`);
  if (!applied && report.planned.length > 0)
    lines.push('Nothing was written. Run with --apply to write it.');
  return lines;
}
