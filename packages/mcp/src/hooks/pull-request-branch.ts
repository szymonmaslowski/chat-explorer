import { execFileSync } from 'node:child_process';
import type { PullRequestBranch } from './turn-forks.js';

// How long the one lookup may take: the turn-end hook has a few seconds in all.
const lookupTimeoutMs = 3_000;

// Looks a pull request's branch up with the git host's `gh` command, in the session's folder, once
// per turn end at most: later numbers get null. No `gh`, no network or no such pull request gives
// null too.
export function pullRequestBranchByGh(): PullRequestBranch {
  let looked = false;
  return (pullRequest) => {
    if (looked) return null;
    looked = true;
    try {
      const branch = execFileSync(
        'gh',
        ['pr', 'view', String(pullRequest), '--json', 'headRefName', '--jq', '.headRefName'],
        { encoding: 'utf8', timeout: lookupTimeoutMs, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      return branch || null;
    } catch {
      return null;
    }
  };
}
