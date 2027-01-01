import { join } from 'node:path';
import { createDaemonClient } from '@chat-explorer/shared/http.js';
import type { Config } from '@chat-explorer/shared/config.js';
import { probe } from '@chat-explorer/shared/health.js';
import type { Exploration } from '@chat-explorer/shared/types.js';
import { postCompactOutput } from './post-compact.js';
import {
  postToolUseOutput,
  postToolUseTexts,
  postToolUseStep,
  readNewTranscriptLines,
} from './post-tool-use.js';
import { type PendingFork } from '@chat-explorer/shared/protocol.js';
import { pullRequestBranchByGh } from './pull-request-branch.js';
import {
  blockOutput,
  endedTurn,
  readSinceLastStop,
  saveStopState,
  stopDecision,
  turnEntries,
} from './stop.js';
import { forksNamed, type PullRequestBranch } from './turn-forks.js';

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

interface HookInput {
  session_id?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  // What the tool call returned: text, blocks, or the tool's own object.
  tool_response?: unknown;
  stop_hook_active?: boolean;
}

const hookNames = ['post-compact', 'post-tool-use', 'stop'];

// Hooks run inside the user's Claude session, so they never start the daemon and never fail.
// `pullRequestBranch`: how the turn-end hook looks up a pull request's branch; tests give their own.
export async function runHook(
  name: string,
  config: Config,
  options: { pullRequestBranch?: () => PullRequestBranch } = {},
) {
  if (!hookNames.includes(name)) return;
  try {
    const input: HookInput = JSON.parse(await readStdin());
    if (!input.session_id) return;
    if ((await probe(config.baseUrl)).state !== 'running') return;
    const request = createDaemonClient(config.baseUrl);
    const output =
      name === 'post-compact'
        ? await postCompact(request, input.session_id)
        : name === 'stop'
          ? await stop(request, input, config, options.pullRequestBranch)
          : await postToolUse(request, input, config);
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // A broken hook must not interrupt the session.
  }
}

type DaemonRequest = ReturnType<typeof createDaemonClient>;

async function postCompact(request: DaemonRequest, sessionId: string) {
  const { exploration } = await request<{ exploration: Exploration | null }>(
    `/api/internal/sessions/${encodeURIComponent(sessionId)}/exploration`,
  );
  return postCompactOutput(exploration);
}

async function postToolUse(request: DaemonRequest, input: HookInput, config: Config) {
  const sessionId = input.session_id!;
  const lines = input.transcript_path
    ? readNewTranscriptLines(input.transcript_path, join(config.home, 'hooks'), sessionId)
    : [];
  const { explorationId, forks, remind, briefRules, forkBriefRules } = await request<{
    explorationId: string | null;
    forks: PendingFork[];
    remind?: boolean;
    briefRules?: string | null;
    forkBriefRules?: { forkId: string; text: string }[];
  }>(`/api/internal/sessions/${encodeURIComponent(sessionId)}/steps`, {
    json: {
      // The lines are read whatever the tool, so the next call reads on after them.
      texts: postToolUseTexts(input.tool_name ?? '', lines),
      ...postToolUseStep(input.tool_name ?? '', input.tool_input ?? {}, input.tool_response),
    },
  });
  return postToolUseOutput(explorationId, forks, remind, briefRules ?? null, forkBriefRules);
}

// At a turn end: work the turn did without posting reaches the chat's main fork as an update, and a
// session that stopped listening is sent back to wait for feedback.
// `pullRequestBranch`: how a pull request's branch is looked up when the turn doesn't show it.
async function stop(
  request: DaemonRequest,
  input: HookInput,
  config: Config,
  pullRequestBranch: () => PullRequestBranch = pullRequestBranchByGh,
) {
  const session = `/api/internal/sessions/${encodeURIComponent(input.session_id!)}`;
  const { attached, listening } = await request<{ attached: boolean; listening: boolean }>(
    `${session}/listening`,
  );
  if (!attached || !input.transcript_path) return null;
  const hooksFolder = join(config.home, 'hooks');
  const read = readSinceLastStop(input.transcript_path, hooksFolder, input.session_id!);
  const turn = endedTurn(read.lines);
  const decision = stopDecision({
    attached,
    listening,
    interrupted: turn.interrupted,
    stopHookActive: input.stop_hook_active === true,
    blocks: read.blocks,
  });
  // Saved first, so a failed post is never tried again for the same turn.
  saveStopState(hooksFolder, input.session_id!, read.position, decision.blocks);
  // A post that fails still leaves the session to be sent back to listen.
  if (turn.update) {
    const forkIds = forksNamed(turnEntries(read.lines), pullRequestBranch());
    await request(`${session}/update`, { json: { content: turn.update, forkIds } }).catch(() => {});
  }
  if (decision.stopped) await request(`${session}/stopped`, { method: 'POST' });
  return decision.block ? blockOutput : null;
}
