export interface ScanChange {
  path: string;
  ranges: [number, number][];
  nameOnly: boolean;
  untracked: boolean;
}

export interface ScannedRepo {
  path: string;
  head: string | null;
  base: string | null;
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
}

export const emptyTree: string;
export function changedRanges(diff: string): Map<string, [number, number][]>;
export function scanWorkspace(options: {
  workspace: string;
  shadow: string;
  previous: { path: string; head: string | null; base: string | null }[] | null;
  startSnapshot: string | null;
}): ScanResult;
