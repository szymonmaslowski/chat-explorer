import {
  factoryRoundLimit,
  type FactoryPhase,
  type FactoryRunDetail,
  type FactoryRunSummary,
  type FactoryStopReason,
  type GateRecord,
  type TranscriptEntry,
} from '@shared/factory';
import type { Step } from '@shared/types';

// One part of a run's view: a state the run was in, with the phases that ran in it, or its end.
export interface FactorySection {
  key: string;
  title: string;
  state: FactoryPhase['state'] | 'done' | 'stopped';
  startedAt: number;
  // Null while the state lasts.
  endedAt: number | null;
  phases: FactoryPhase[];
}

const stateTitle = (phase: FactoryPhase) =>
  phase.state === 'building'
    ? 'Building'
    : `${phase.state === 'reviewing' ? 'Reviewing' : 'Fixing'} round ${phase.round}`;

// The run's states in the order they came, oldest first, each with its phases: a phase run again
// after a runner's restart stays in its state's section. An ended run closes with Done or Stopped.
export function factorySections(detail: FactoryRunDetail): FactorySection[] {
  const sections: FactorySection[] = [];
  for (const phase of detail.phases) {
    const last = sections.at(-1);
    if (last && last.state === phase.state && last.phases[0]!.round === phase.round) {
      last.phases.push(phase);
      last.endedAt = phase.endedAt;
      continue;
    }
    sections.push({
      key: phase.id,
      title: stateTitle(phase),
      state: phase.state,
      startedAt: phase.startedAt,
      endedAt: phase.endedAt,
      phases: [phase],
    });
  }
  const { run } = detail;
  if (run.endedAt !== null && (run.state === 'done' || run.state === 'stopped')) {
    sections.push({
      key: `end ${run.id}`,
      title: run.state === 'done' ? 'Done' : 'Stopped',
      state: run.state,
      startedAt: run.endedAt,
      endedAt: run.endedAt,
      phases: [],
    });
  }
  return sections;
}

// A phase only moves on, by marks it never loses: it ends, it may resume once, its transcript may
// reach its cap, each apart from the others. So two copies of it, from a read and a live event that
// came in either order, join into the one that has the marks of both.
export function joinPhaseCopies(first: FactoryPhase, second: FactoryPhase): FactoryPhase {
  return {
    ...(first.endedAt === null ? second : first),
    resumedAfter: first.resumedAfter ?? second.resumedAfter,
    transcriptTruncated: first.transcriptTruncated || second.transcriptTruncated,
  };
}

// A read's phases with those that came live, by id, in the order they started. A read the daemon
// answered before a phase began, or before it moved on, can't then take back what came live after.
export function mergePhases(read: FactoryPhase[], live: Iterable<FactoryPhase>) {
  const byId = new Map(read.map((phase) => [phase.id, phase]));
  for (const phase of live) {
    const known = byId.get(phase.id);
    byId.set(phase.id, known ? joinPhaseCopies(known, phase) : phase);
  }
  return [...byId.values()].sort((first, second) => first.startedAt - second.startedAt);
}

// By finding, the round of the review that marked it resolved.
export function resolvedRounds(phases: FactoryPhase[]) {
  const rounds = new Map<string, number>();
  for (const phase of phases) {
    if (phase.role !== 'reviewer' || !phase.report) continue;
    for (const previous of phase.report.previous) {
      if (previous.status === 'resolved' && !rounds.has(previous.findingId)) {
        rounds.set(previous.findingId, phase.round);
      }
    }
  }
  return rounds;
}

// What a phase did, in the shape the conversation's steps have: the agent's text, where it went on
// after its container stopped, and each tool call by its summary with the result that came back for
// it, matched by the step they share.
export function transcriptSteps(entries: TranscriptEntry[]): Step[] {
  const steps: Step[] = [];
  const awaitingResult = new Map<string, Step>();
  for (const entry of entries) {
    const shown = { id: String(entry.id), createdAt: entry.createdAt };
    if (entry.kind === 'text' || entry.kind === 'resumed') {
      steps.push({ ...shown, kind: entry.kind, text: entry.text, result: null });
      continue;
    }
    const waiting = entry.stepId === null ? undefined : awaitingResult.get(entry.stepId);
    if (entry.kind === 'tool-result' && waiting) {
      waiting.result = entry.text;
      awaitingResult.delete(entry.stepId!);
      continue;
    }
    const step: Step =
      entry.kind === 'tool'
        ? { ...shown, kind: 'tool', text: entry.text, result: null }
        : { ...shown, kind: 'tool', text: 'A tool call’s result', result: entry.text };
    if (entry.kind === 'tool' && entry.stepId !== null) awaitingResult.set(entry.stepId, step);
    steps.push(step);
  }
  return steps;
}

export function formatDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const stopReasonText: Record<FactoryStopReason, string> = {
  failed: 'A phase failed',
  round_limit: `Findings still open after ${factoryRoundLimit} review rounds`,
  cancelled: 'Stopped by the fork or from here',
};

// A run that stopped short of Done for a reason worth the reader's attention.
export const runFailed = (run: Pick<FactoryRunSummary, 'state' | 'stopReason'>) =>
  run.state === 'stopped' && (run.stopReason === 'failed' || run.stopReason === 'round_limit');

// The pull request a gate verdict was about, on the git host the review App posts to.
export const pullRequestUrl = (gate: GateRecord) =>
  gate.verdict.posted
    ? `https://github.com/${gate.verdict.repository}/pull/${gate.pullRequest}`
    : null;
