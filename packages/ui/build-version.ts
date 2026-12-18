import { execFileSync } from 'node:child_process';

// The label on the settings page. It holds no build time, so a rebuild of the same code gives
// the same bundle, and phones are offered a new version only when the code changed.
export function buildVersionLabel(commit: string | null, hasUncommittedChanges: boolean) {
  if (!commit) return 'unknown';
  return hasUncommittedChanges ? `${commit}-dirty` : commit;
}

export function currentBuildVersion() {
  try {
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    return buildVersionLabel(
      git('rev-parse', '--short', 'HEAD'),
      git('status', '--porcelain') !== '',
    );
  } catch {
    // A source archive has no git history.
    return buildVersionLabel(null, false);
  }
}
