import { idAlphabet, idLength, idPattern, withPrefix } from '@chat-explorer/shared/ids.js';
import { maxNamedForks } from '@chat-explorer/shared/updates.js';
import { isChatExplorerTool } from './post-tool-use.js';

interface Block {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  id?: string;
  tool_use_id?: string;
  content?: string | { type: string; text?: string }[];
}

export interface TurnEntry {
  type?: string;
  isSidechain?: boolean;
  message?: { content?: string | Block[] };
}

// Looks a pull request up by its number and gives its branch, or null when it can't.
export type PullRequestBranch = (pullRequest: number) => string | null;

const idCharacters = `[${idAlphabet}]{${idLength}}`;
const forkId = new RegExp(`^fork_${idCharacters}$`);
// A fork's branch, as the owner's forks name theirs: fork/<fork id>/<topic>.
const forkBranch = new RegExp(`fork/(fork_${idCharacters})/[\\w./-]+`, 'g');
const pullRequestInCommand = /\bgh\s+pr\s+\w+\s+#?(\d+)\b/g;
const pullRequestInResult = /(?:#|\/pull\/)(\d+)\b/g;
// A command that acts on one branch or pull request, whose output is about it, as against one that
// lists many, such as `git log`, `git branch` or `gh pr list`, whose output names forks untouched.
const actsOnBranch = /\bgit\s+(?:push|checkout|switch)\b|\bgh\s+pr\s+(?!list\b|status\b)\w+/;

const stringsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(stringsIn)
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(stringsIn)
        : [];

const resultText = (block: Block) =>
  typeof block.content === 'string'
    ? block.content
    : (block.content ?? []).map((part) => part.text ?? '').join('\n');

const matches = (pattern: RegExp, text: string) =>
  [...text.matchAll(pattern)].map((match) => match[1]!);

// The one fork these ids name, or null for none or several.
const onlyFork = (forkIds: string[]) => (new Set(forkIds).size === 1 ? forkIds[0]! : null);

// The forks a turn's work was about, in order of first mention: a chat-explorer tool's `forkId`, a
// fork's branch in a tool call, or in the result of a call that acts on a branch, or a pull request
// such a `gh pr` command named or printed, by its branch. A pull request's branch comes from the
// turn itself when it shows one fork's branch with the number, and else from `branchOf`.
export function forksNamed(turn: readonly TurnEntry[], branchOf: PullRequestBranch) {
  // What each call ran, by its id, so a result is read with the call that made it.
  const callText = new Map<string, string>();
  const mentions: ({ forkId: string } | { pullRequest: number })[] = [];
  const branchOfPullRequest = new Map<number, string>();
  // `alongside`: where else the pull requests' branch may show, as the command that printed them.
  // A text showing the branches of several forks pairs none of them with a pull request.
  const note = (text: string, pullRequests: string[], alongside = '') => {
    const forkIds = matches(forkBranch, text);
    for (const found of forkIds) mentions.push({ forkId: found });
    const branch =
      onlyFork(forkIds) ?? (forkIds.length === 0 ? onlyFork(matches(forkBranch, alongside)) : null);
    for (const number of pullRequests) {
      mentions.push({ pullRequest: Number(number) });
      if (branch) branchOfPullRequest.set(Number(number), branch);
    }
  };
  for (const entry of turn) {
    if (entry.isSidechain || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (block.type === 'tool_use' && block.name) {
        const named = block.input?.forkId ?? block.input?.fork_id;
        if (isChatExplorerTool(block.name) && typeof named === 'string') {
          const id = idPattern.test(named) ? withPrefix('fork', named) : named;
          if (forkId.test(id)) mentions.push({ forkId: id });
        }
        const text = stringsIn(block.input).join('\n');
        if (block.id) callText.set(block.id, text);
        note(text, matches(pullRequestInCommand, text));
      } else if (block.type === 'tool_result') {
        const ranBy = block.tool_use_id ? (callText.get(block.tool_use_id) ?? '') : '';
        if (!actsOnBranch.test(ranBy)) continue;
        const text = resultText(block);
        const printedByGh = /\bgh\s/.test(ranBy);
        note(text, printedByGh ? matches(pullRequestInResult, text) : [], ranBy);
        // A result names the pull request its call asked about, with the branch it printed.
        const shownBranch = onlyFork(matches(forkBranch, text));
        if (shownBranch) {
          for (const number of matches(pullRequestInCommand, ranBy)) {
            branchOfPullRequest.set(Number(number), shownBranch);
          }
        }
      }
    }
  }
  // Each pull request the turn doesn't pair with a branch is looked up once.
  const lookups = new Map<number, string | undefined>();
  const lookedUp = (pullRequest: number) => {
    if (!lookups.has(pullRequest)) {
      lookups.set(pullRequest, matches(forkBranch, branchOf(pullRequest) ?? '')[0]);
    }
    return lookups.get(pullRequest);
  };
  const forkIds: string[] = [];
  for (const mention of mentions) {
    const found =
      'forkId' in mention
        ? mention.forkId
        : (branchOfPullRequest.get(mention.pullRequest) ?? lookedUp(mention.pullRequest));
    if (found && !forkIds.includes(found)) forkIds.push(found);
    if (forkIds.length === maxNamedForks) break;
  }
  return forkIds;
}
