import {
  factoryRoundLimit,
  type FactoryRun,
  type OpenFinding,
  type WorkspaceScan,
} from '@chat-explorer/shared/factory.js';
import { emptyTree, type ScanChange, type ScanResult } from '../../scan/workspace-scan.mjs';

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

// What each repository's diffs are: from the run's start, and from what the last review saw.
function rangesOf(scan: ScanResult, reviewed: WorkspaceScan | null) {
  return scan.repos.map((repo) => {
    const whole = repo.base
      ? `\`git diff ${repo.base}\` (${short(repo.base)}..HEAD, plus uncommitted and untracked files)`
      : `\`git diff ${emptyTree}\` (every commit is new, plus untracked files)`;
    const before = reviewed?.repos.find((earlier) => earlier.path === repo.path)?.head ?? null;
    const round =
      before === null
        ? 'the same as the whole run'
        : before === repo.head
          ? 'no new commit since the last review'
          : `\`git diff ${before} HEAD\``;
    const state = repo.clean ? 'clean' : 'has uncommitted changes';
    return `- \`${repo.path}\`: HEAD ${short(repo.head)}, ${state}. Whole run: ${whole}. This round: ${round}.`;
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
    `## Repositories\n\n${[...rangesOf(scan, progress.reviewedScan), ...removed].join('\n') || 'No git repository in the workspace.'}`,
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
