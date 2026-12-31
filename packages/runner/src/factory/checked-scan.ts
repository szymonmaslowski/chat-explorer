import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { PhaseDiff, ScanChange, ScanResult } from '../../scan/workspace-scan.mjs';

// The scan runs where the agents' files can reach it, so its output is checked like any input.
export class ScanOutputError extends Error {}

const shaPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const maxPath = 1_000;

type JsonObject = { [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fail(what: string): never {
  throw new ScanOutputError(`The workspace scan returned ${what}.`);
}

function sha(value: unknown, nullable: boolean) {
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || !shaPattern.test(value)) fail('a commit that is not a hash');
  return value;
}

// A path inside the workspace, as git prints it: relative, with no way up.
function path(value: unknown) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxPath) fail('a bad path');
  if (isAbsolute(value) || value.split('/').includes('..') || value.includes('\0')) {
    fail('a path outside the workspace');
  }
  return value;
}

function changes(value: unknown): ScanChange[] {
  if (!Array.isArray(value)) fail('changes that are not a list');
  return value.map((change: unknown) => {
    if (!isObject(change) || !Array.isArray(change.ranges)) fail('a bad change');
    const ranges = change.ranges.map((range: unknown) => {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)) {
        fail('a bad line range');
      }
      return [range[0], range[1]] as [number, number];
    });
    return {
      path: path(change.path),
      ranges,
      nameOnly: change.nameOnly === true,
      untracked: change.untracked === true,
    };
  });
}

function remotes(value: unknown) {
  if (!Array.isArray(value) || value.length > 50) fail('remotes that are not a list');
  return value.map((url: unknown) => {
    if (typeof url !== 'string' || url.length > maxPath || /[\0\n]/.test(url)) fail('a bad remote');
    return url;
  });
}

// A branch name as git allows it, which the Reviewer's message shows.
function branch(value: unknown) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) fail('a bad branch');
  if (/[\u0000-\u001f\u007f`]/.test(value)) fail('a bad branch');
  return value;
}

function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail('a bad fingerprint');
  return value;
}

function phaseDiff(value: unknown, maxLength: number): PhaseDiff | null {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || !Array.isArray(value.repos) || typeof value.outside !== 'string') {
    fail('a bad phase diff');
  }
  const repos = value.repos.map((repo: unknown) => {
    if (!isObject(repo) || typeof repo.diff !== 'string') fail('a bad phase diff');
    return { path: repo.path === '.' ? '.' : path(repo.path), diff: repo.diff };
  });
  const length = repos.reduce((total, repo) => total + repo.diff.length, value.outside.length);
  if (length > maxLength) fail('a phase diff over its cap');
  return { repos, outside: value.outside, truncated: value.truncated === true };
}

const count = (value: unknown) =>
  Number.isInteger(value) && Number(value) >= 0 ? Number(value) : 0;

// `phaseDiffMaxLength`: the cap the scan was given for the phase's diff.
export function checkedScan(value: unknown, phaseDiffMaxLength = 0): ScanResult {
  if (!isObject(value) || !Array.isArray(value.repos) || !Array.isArray(value.removed)) {
    fail('something that is not a scan');
  }
  if (!isObject(value.outside) || typeof value.outside.diff !== 'string') fail('no outside diff');
  return {
    snapshot: sha(value.snapshot, false)!,
    phaseDiff: phaseDiff(value.phaseDiff, phaseDiffMaxLength),
    repos: value.repos.map((repo: unknown) => {
      if (!isObject(repo)) fail('a bad repository');
      return {
        path: repo.path === '.' ? '.' : path(repo.path),
        head: sha(repo.head, true),
        base: sha(repo.base, true),
        diffFrom: sha(repo.diffFrom, true),
        roundFrom: sha(repo.roundFrom, true),
        branch: branch(repo.branch),
        clean: repo.clean === true,
        uncommitted: repo.uncommitted === null ? null : digest(repo.uncommitted),
        remotes: remotes(repo.remotes),
        changes: changes(repo.changes),
        moreChanges: count(repo.moreChanges),
      };
    }),
    removed: value.removed.map((repo: unknown) => {
      if (!isObject(repo)) fail('a bad removed repository');
      return { path: repo.path === '.' ? '.' : path(repo.path), head: sha(repo.head, true) };
    }),
    outside: {
      changes: changes(value.outside.changes),
      moreChanges: count(value.outside.moreChanges),
      diff: value.outside.diff,
    },
  };
}

// A repository's head, read from its files on the host without running git, which would read
// the config the agents could have written. Null when it has no commit, or a layout this doesn't
// read, such as a worktree whose git folder is elsewhere.
export function headFromFiles(repository: string) {
  const gitFolder = join(repository, '.git');
  if (!existsSync(gitFolder) || !statSync(gitFolder).isDirectory()) return null;
  const head = readFileSync(join(gitFolder, 'HEAD'), 'utf8').trim();
  if (shaPattern.test(head)) return head;
  const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1];
  if (!ref || ref.split('/').includes('..')) return null;
  const refFile = resolve(gitFolder, ref);
  if (relative(gitFolder, refFile).startsWith('..')) return null;
  if (existsSync(refFile)) {
    const loose = readFileSync(refFile, 'utf8').trim();
    return shaPattern.test(loose) ? loose : null;
  }
  const packed = join(gitFolder, 'packed-refs');
  if (!existsSync(packed)) return null;
  for (const line of readFileSync(packed, 'utf8').split('\n')) {
    const [hash, name] = line.split(' ');
    if (name === ref && hash && shaPattern.test(hash)) return hash;
  }
  return null;
}
