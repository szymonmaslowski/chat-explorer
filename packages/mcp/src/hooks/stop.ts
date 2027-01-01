import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { toolSummary } from '@chat-explorer/shared/tool-summary.js';
import { isChatExplorerTool } from './post-tool-use.js';

// How much of an ended turn goes into its update.
const maxTextLength = 4_000;
const maxSteps = 20;
// How much of a transcript the first turn end of a session reads back, to find where its turn began.
const firstReadBytes = 4 * 1024 * 1024;
// How many times in a row a turn end is sent back to wait for feedback before the session may stop.
export const maxBlocks = 2;
export const keepListeningReason = 'Call await_feedback now.';
// What the agent's engine writes into the transcript when the user stops a turn by hand.
const interruptMarker = '[Request interrupted';
// How the engine may hand a block's reason back to the agent, as a user entry that starts no turn.
const blockFeedbackMarker = 'Stop hook feedback';

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface TranscriptEntry {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { content?: string | ContentBlock[] };
}

const isChatExplorerCall = (name: string, tool: string) =>
  isChatExplorerTool(name) && name.endsWith(`__${tool}`);

function parse(raw: string): TranscriptEntry | null {
  try {
    return JSON.parse(raw) as TranscriptEntry;
  } catch {
    return null;
  }
}

function userText(entry: TranscriptEntry) {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  return (content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

const isInterrupt = (entry: TranscriptEntry) => userText(entry).trim().startsWith(interruptMarker);
const isBlockFeedback = (entry: TranscriptEntry) =>
  userText(entry).trim().startsWith(blockFeedbackMarker);

// A user entry that starts a turn: something the user typed, or a notice such as a finished
// background task, as against the results of the turn's own tool calls, an interrupt marker, or
// the reason of a block this hook made.
function startsTurn(entry: TranscriptEntry) {
  if (entry.type !== 'user' || entry.isSidechain || entry.isMeta) return false;
  const content = entry.message?.content;
  const prompt =
    typeof content === 'string'
      ? content.trim() !== ''
      : (content ?? []).some((block) => block.type !== 'tool_result');
  return prompt && !isInterrupt(entry) && !isBlockFeedback(entry);
}

// The entries of the turn that just ended: those after the newest one that started a turn.
export function turnEntries(lines: string[]) {
  const entries = lines.map(parse).filter((entry) => entry !== null);
  return entries.slice(entries.findLastIndex(startsTurn) + 1);
}

const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

// What the turn that just ended leaves to post, from the transcript lines read since the last turn
// end: an update for the chat's main fork when the turn worked with tools but posted nothing to the
// chat, or null. A turn that only waited for feedback, or the user stopped, posts nothing. Whether
// it was interrupted goes to the stop decision.
export function endedTurn(lines: string[]) {
  const turn = turnEntries(lines);
  const interrupted = turn.some(
    (entry) => entry.type === 'user' && !entry.isSidechain && isInterrupt(entry),
  );
  const calls: ContentBlock[] = [];
  let finalTexts: string[] = [];
  for (const entry of turn) {
    if (entry.type !== 'assistant' || entry.isSidechain) continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === 'tool_use' && block.name) {
        calls.push(block);
        finalTexts = [];
      } else if (block.type === 'text' && block.text?.trim()) {
        finalTexts.push(block.text.trim());
      }
    }
  }
  const posted = calls.some((call) => isChatExplorerCall(call.name!, 'add_message'));
  const onlyWaited = calls.every((call) => isChatExplorerCall(call.name!, 'await_feedback'));
  if (interrupted || calls.length === 0 || posted || onlyWaited) {
    return { update: null, interrupted };
  }
  const steps = calls
    .filter((call) => !isChatExplorerTool(call.name!))
    .map((call) => toolSummary(call.name!, call.input ?? {}));
  const text = cut(finalTexts.join('\n\n'), maxTextLength);
  if (text === '' && steps.length === 0) return { update: null, interrupted };
  const shown = steps.slice(0, maxSteps);
  const stepsPart =
    steps.length === 0
      ? ''
      : [
          '**Steps**',
          shown.map((step) => `- ${step}`).join('\n') +
            (steps.length > shown.length ? `\n- and ${steps.length - shown.length} more` : ''),
        ].join('\n\n');
  return {
    update: [text, stepsPart].filter((part) => part !== '').join('\n\n'),
    interrupted,
  };
}

// Whether the turn end goes back to the agent to wait for feedback, the consecutive blocks so far,
// and whether the daemon is told the session stopped listening. Only an attached session that has
// no wait open is sent back, never one the user stopped by hand, and only `maxBlocks` times in a
// row. Only the engine's own flag says a turn end follows one of these blocks: a turn that a new
// prompt or notice started counts again from none. The transcript isn't trusted for that, since
// the engine may write a block's reason there as a user entry.
export function stopDecision(input: {
  attached: boolean;
  listening: boolean;
  interrupted: boolean;
  stopHookActive: boolean;
  blocks: number;
}) {
  if (!input.attached) return { block: false, blocks: 0, stopped: false };
  if (input.listening) return { block: false, blocks: 0, stopped: false };
  const blocks = input.stopHookActive ? input.blocks : 0;
  if (input.interrupted || blocks >= maxBlocks) return { block: false, blocks, stopped: true };
  return { block: true, blocks: blocks + 1, stopped: false };
}

interface StopState {
  position: number;
  blocks: number;
}

const statePath = (hooksFolder: string, sessionId: string) =>
  join(hooksFolder, `${sessionId}.stop`);

// The transcript lines added since the session's last turn end, and the blocks in a row so far.
// The first turn end of a session reads back far enough to find where its turn began.
export function readSinceLastStop(transcriptPath: string, hooksFolder: string, sessionId: string) {
  const size = statSync(transcriptPath).size;
  let state: StopState | null = null;
  try {
    state = JSON.parse(readFileSync(statePath(hooksFolder, sessionId), 'utf8')) as StopState;
  } catch {
    state = null;
  }
  const known = state && Number.isFinite(state.position) && state.position <= size;
  const from = known ? state!.position : Math.max(0, size - firstReadBytes);
  const buffer = Buffer.alloc(size - from);
  const file = openSync(transcriptPath, 'r');
  try {
    readSync(file, buffer, 0, buffer.length, from);
  } finally {
    closeSync(file);
  }
  const text = buffer.toString('utf8');
  // A line still being written waits for the next turn end.
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  const lines = complete.split('\n').filter(Boolean);
  // A read that starts inside the file begins halfway through a line.
  if (!known && from > 0) lines.shift();
  return {
    lines,
    position: from + Buffer.byteLength(complete),
    blocks: known ? (state!.blocks ?? 0) : 0,
  };
}

export function saveStopState(
  hooksFolder: string,
  sessionId: string,
  position: number,
  blocks: number,
) {
  mkdirSync(hooksFolder, { recursive: true });
  writeFileSync(statePath(hooksFolder, sessionId), JSON.stringify({ position, blocks }));
}

export const blockOutput = { decision: 'block', reason: keepListeningReason } as const;
