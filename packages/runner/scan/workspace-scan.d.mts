import type { PhaseDiff, ScanChange } from '@chat-explorer/shared/factory.js';

export type { PhaseDiff, ScanChange };

export interface ScannedRepo {
  path: string;
  head: string | null;
  base: string | null;
  // Where the whole run's diff starts: the merge-base of base and head, or base without one.
  diffFrom: string | null;
  // Where this round's diff starts: the merge-base of the reviewed head and head, or the reviewed
  // head without one; null before any review saw the repository.
  roundFrom: string | null;
  // Null on a detached HEAD.
  branch: string | null;
  clean: boolean;
  uncommitted: string | null;
  changes: ScanChange[];
  remotes: string[];
  moreChanges: number;
}

export interface ScanResult {
  snapshot: string;
  repos: ScannedRepo[];
  removed: { path: string; head: string | null }[];
  outside: { changes: ScanChange[]; moreChanges: number; diff: string };
  // Asked for with `phaseDiffSince`: what the phase changed, capped.
  phaseDiff: PhaseDiff | null;
}

export const emptyTree: string;
export function changedRanges(diff: string): Map<string, [number, number][]>;
export function scanWorkspace(options: {
  workspace: string;
  shadow: string;
  previous: { path: string; head: string | null; base: string | null }[] | null;
  reviewed: { path: string; head: string | null }[] | null;
  startSnapshot: string | null;
  phaseDiffSince?: { snapshot: string; maxLength: number } | null;
}): ScanResult;
