import {
  factoryRoundLimit,
  type FactoryRun,
  type OpenFinding,
  type RepoScan,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import {
  emptyTree,
  type ScanChange,
  type ScannedRepo,
  type ScanResult,
} from '../../scan/workspace-scan.mjs';

// Where the Reviewer finds the diff of the files outside any repository, in its own /tmp.
export const outsideDiffFile = '/tmp/factory/outside-repositories.diff';

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : 'nothing');

function indexLine(change: ScanChange) {
  if (change.nameOnly) return `- ${change.path} (listed by name only)`;
  const ranges = change.ranges.map(([start, end]) =>
    start === end ? `${start}` : `${start}-${end}`,
  );
  return `- ${change.path}${ranges.length > 0 ? `:${ranges.join(', ')}` : ''}${change.untracked ? ' (new, not committed)' : ''}`;
}

const branchName = (branch: string | null, head: string | null) =>
  branch === null ? `detached at ${short(head)}` : `\`${branch}\``;

// The branch it is on, and the one it started the run on when that was another.
function branchOf(repo: ScannedRepo, start: RepoScan | undefined) {
  const now = branchName(repo.branch, repo.head);
  if (start?.branch === undefined || start.branch === repo.branch) return `branch ${now}`;
  return `branch: ${branchName(start.branch, start.head)} → ${now}`;
}

// A diff from where `from`'s history meets HEAD's hides what only `from` had, as after a reset or a
// switch of branch, so the Reviewer is told how to see those commits.
function leftOut(what: string, from: string | null, meetsAt: string | null) {
  if (from === null || meetsAt === null || from === meetsAt) return '';
  return ` (${what} ${short(from)} isn't in HEAD's history: \`git log ${meetsAt}..${from}\` lists its commits that HEAD doesn't have)`;
}

// What each repository's diffs are: from the run's start, and from what the last review saw. Both
// start where the earlier commit's history meets HEAD's, so a switch of branch brings in no commit
// of the other branch.
function rangesOf(scan: ScanResult, start: WorkspaceScan | null, reviewed: WorkspaceScan | null) {
  return scan.repos.map((repo) => {
    const whole = repo.diffFrom
      ? `\`git diff ${repo.diffFrom}\` (${short(repo.diffFrom)}..HEAD, plus uncommitted and untracked files)${leftOut('the start', repo.base, repo.diffFrom)}`
      : `\`git diff ${emptyTree}\` (every commit is new, plus untracked files)`;
    const before = reviewed?.repos.find((earlier) => earlier.path === repo.path)?.head ?? null;
    const round =
      before === null
        ? 'the same as the whole run'
        : before === repo.head
          ? 'no new commit since the last review'
          : `\`git diff ${repo.roundFrom ?? before} HEAD\`${leftOut('the reviewed head', before, repo.roundFrom)}`;
    const state = repo.clean ? 'clean' : 'has uncommitted changes';
    const startRepo = start?.repos.find((earlier) => earlier.path === repo.path);
    return `- \`${repo.path}\`: ${branchOf(repo, startRepo)}, HEAD ${short(repo.head)}, ${state}. Whole run: ${whole}. This round: ${round}.`;
  });
}

const findingsJson = (findings: OpenFinding[]) => JSON.stringify(findings, null, 2);

// The Reviewer's message each round: about a thousand tokens of pointers, not the diffs, which it
// reads itself from the repositories.
export function reviewerMessage(input: { run: FactoryRun; workspace: string; scan: ScanResult }) {
  const { run, workspace, scan } = input;
  const { progress } = run;
  const index = [...scan.repos.flatMap((repo) => repo.changes), ...scan.outside.changes].map(
    indexLine,
  );
  const more = scan.repos.reduce(
    (count, repo) => count + repo.moreChanges,
    scan.outside.moreChanges,
  );
  const removed = scan.removed.map(
    (repo) =>
      `- \`${repo.path}\`: removed, was at ${short(repo.head)}. There is nothing left to diff.`,
  );
  const report = progress.builderReport;
  const sections = [
    `# Review, round ${run.round} of ${factoryRoundLimit}`,
    `The workspace is ${workspace}, read-only. Copy anything you need to build or test into /tmp.`,
    `## The task, as the fork gave it\n\n${run.task}`,
    `## Repositories\n\n${[...rangesOf(scan, progress.startScan, progress.reviewedScan), ...removed].join('\n') || 'No git repository in the workspace.'}`,
    scan.outside.changes.length > 0
      ? `## Files outside any repository\n\nThey have no git you can use: their diff since the start is in ${outsideDiffFile}.`
      : null,
    `## Changed files since the start\n\n${index.length > 0 ? index.join('\n') : 'None.'}${more > 0 ? `\n- and ${more} more files` : ''}`,
    report
      ? `## The Builder's report: its claims, which you check\n\nSummary: ${report.summary}\n\nChecks: ${report.checks}`
      : null,
    progress.findings.length > 0
      ? `## Findings still open, with the Builder's answers\n\n\`\`\`json\n${findingsJson(progress.findings)}\n\`\`\``
      : null,
  ];
  return sections.filter((section) => section !== null).join('\n\n');
}

// The Builder's message: the task when building, the open findings when fixing.
export function builderMessage(input: { run: FactoryRun; workspace: string }) {
  const { run, workspace } = input;
  if (run.state === 'building') {
    return `# Task\n\n${run.task}\n\nThe workspace is ${workspace}.`;
  }
  return [
    `# Review round ${run.round} of ${factoryRoundLimit}: changes requested`,
    `The Reviewer's summary: ${run.progress.reviewSummary ?? ''}`,
    `Answer every open finding by its id: fixed (say where), declined (say why) or question.\n\n\`\`\`json\n${findingsJson(run.progress.findings)}\n\`\`\``,
  ].join('\n\n');
}
