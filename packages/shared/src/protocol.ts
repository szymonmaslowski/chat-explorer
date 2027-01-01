// What the backend and its clients (the runner, the plugin's MCP server and hooks) send each other
// over HTTP, beyond the chat's own records in types.ts.
import type { ClaudeModel, CompletionModel } from './models.js';
import type { ForkNetwork } from './network.js';
import type { ForkKind, ForkRun, NoteAuthor, Role } from './types.js';

export interface Lease {
  forkId: string;
  explorationId: string;
  leaseId: string;
  attempt: number;
  // The engine session from earlier turns, to resume; null for a fork's first run.
  sessionId: string | null;
  // What the engine sends to the job tools; it stops working when the lease ends.
  toolsToken: string;
  // The attempt before this one died mid-turn: Claude is told its last turn was cut off.
  cutOff: boolean;
  // The fork whose engine keeps `sessionId` so far: the engine copies it to this fork before it
  // resumes it, as for the new half of a split. Missing or null when the fork has it already.
  sessionCopyFrom?: string | null;
  // The run resumes `sessionId` cut after this entry, into a new session, as for the half of a split
  // that keeps the fork. Missing or null to resume it whole.
  cutAtEntryId?: string | null;
  // The fork whose workspace the runner copies into this fork's before anything else, as for the
  // new half of a coding fork's split. Missing or null when there is nothing to copy.
  workspaceCopyFrom?: string | null;
}

// Where a fork's engine session stood when a turn ended: the turn's last entry in it, which a later
// run can cut the session at.
export interface SessionEntry {
  sessionId: string;
  entryId: string;
}

export interface PendingMessage {
  id: string;
  text: string;
}

export interface RunUsage {
  model: string;
  contextTokens: number;
  contextWindow: number | null;
  // How long the provider keeps this request's prompt cache, as far as the engine adapter can
  // tell; null when the response didn't say. It decides whether asking the fork's session is cheap.
  cacheLifetimeMs?: number | null;
}

// What a runner needs to start an engine for a fork: the model, the standing instructions, and for
// a fork without an engine session yet, the conversation it continues.
export interface RunContext {
  model: ClaudeModel;
  // The fork's coding switch. The runner still checks its own config before it honours it.
  coding: boolean;
  // The fork's allowed hosts. The runner uses them for a coding fork only.
  network: ForkNetwork;
  systemPrompt: string;
  // Put before the first messages of a new session; null when the session is resumed, or while a
  // Brief has to be written first.
  history: string | null;
  // Set instead of a history when the new session starts from a Brief nobody has written yet: the
  // runner gets it written with a completion, sends it with `writtenBrief`, then asks for the
  // context again.
  writeBrief?: BriefToWrite | null;
  // A factory run is active on the fork: its own container gets the workspace read-only.
  workspaceReadOnly: boolean;
}

export interface BriefToWrite {
  // The message the Brief is written as of.
  pointId: string;
  prompt: string;
  model: CompletionModel;
}

// A Brief the writer writes for a fork of its own, as after a split, apart from any run of it.
export interface BriefWrite extends BriefToWrite {
  forkId: string;
}

// What a running engine gets next: new messages, or a stop the reader asked for.
export interface RunInput {
  messages: PendingMessage[];
  // What changed in the chat's other forks since the engine last heard.
  others: string | null;
  // Set when the fork's last reply had no Brief. It goes before a message that starts a turn, and
  // not into a turn still running, whose final reply brings one.
  briefReminder: string | null;
  stop: boolean;
  // The reader asked for a fresh container: let this one go once no turn runs.
  restart: boolean;
  // The fork's coding switch now, which may differ from the one its container started with.
  coding: boolean;
  // The fork's model now, which may differ from the one its engine started with.
  model: ClaudeModel;
  // The fork's allowed hosts now.
  network: ForkNetwork;
  // Whether a factory run holds the workspace now, which may differ from when the container started.
  workspaceReadOnly: boolean;
  // The reader asked for a fresh Brief: what to ask the engine, and the fork's newest message,
  // which the engine has seen and the Brief will cover.
  briefAsk: { text: string; seenUpTo: string } | null;
}

// A final reply of only this is not posted: everything went out with the answer tool already.
export const noReply = '[no reply]';

// Every runner call names its runner, so the backend can refuse one that another runner replaced,
// and that runner then stops.
export const runnerIdHeader = 'x-runner-id';
export const runnerReplacedError = 'runner_replaced';

export interface UserMessageText {
  id: string;
  text: string;
}

export interface PendingFork {
  forkId: string;
  parentForkId: string | null;
  isNewFork: boolean;
  baseMessageId: string | null;
  inReplyTo: string;
  userMessages: UserMessageText[];
  // The start of the message the user answered, so Claude can tell which answer they mean when
  // one session answers many forks.
  repliesTo: { messageId: string; excerpt: string } | null;
  // Set when the fork's last reply ended with neither a Brief nor the unchanged marker.
  briefReminder: string | null;
  // The user's own rules for this fork's Brief, which win over the chat's; null when it has none.
  forkBriefRules: string | null;
  // What the app tells the agent about the fork before its messages, once, as after a split.
  notices: string | null;
}

export interface ForkMapEntry {
  id: string;
  parentForkId: string | null;
  baseMessageId: string | null;
  summary: string;
  kind: ForkKind;
  messageCount: number;
  awaitingAnswer: boolean;
  // Set only on the fork the user archived; the forks below it keep their own state.
  archived: boolean;
  // When the fork last got a message, a summary or a settings change. Archiving doesn't count.
  updatedAt: number;
  settings: ForkMapSettings;
  run: ForkRun | null;
}

// What a fork's container may do, and the model it is answered with: null follows the chat's.
export interface ForkMapSettings extends ForkNetwork {
  coding: boolean;
  model: ClaudeModel | null;
}

export interface ForkRead {
  forkId: string;
  messages: {
    id: string;
    forkId: string;
    role: Role;
    text: string;
    truncated?: true;
    // Only on an update, an answer no user message asked for; every other message is a reply.
    kind?: 'update';
    createdAt: number;
  }[];
  omitted: { count: number; forks: { id: string; summary: string }[] } | null;
}

export interface BriefAsk {
  forkId: string;
  inReplyTo: string;
  text: string;
}

export interface NoteNeedingTopic {
  noteId: string;
  groupId: string;
  description: string;
}

// Group names and note topics, which Claude gets with every feedback.
export interface NotesIndex {
  groups: {
    id: string;
    name: string;
    checklist: boolean;
    notes: { id: string; topic: string | null; category: string | null; checked: boolean }[];
  }[];
}

export interface NoteFacts {
  id: string;
  topic: string | null;
  category: string | null;
  checked: boolean;
  createdBy: NoteAuthor;
  updatedAt: number;
}

export interface NotesList {
  groups: {
    id: string;
    name: string;
    checklist: boolean;
    notes: (NoteFacts & { length: number })[];
  }[];
}

export interface NotesRead {
  notes: (NoteFacts & { groupId: string; groupName: string; description: string })[];
  // Notes asked for that did not fit in this read, for another call.
  notShown: { id: string; topic: string | null; length: number }[];
}

export interface NotesFound {
  notes: { id: string; groupId: string; topic: string | null; snippet: string }[];
  more: boolean;
}

export type FeedbackResult =
  | {
      status: 'feedback';
      forks: PendingFork[];
      // The user's rules for how the chat's forks write their Brief, when they set any. They hold for
      // every fork in the batch, so they come once.
      briefRules: string | null;
      notesNeedingTopic: NoteNeedingTopic[];
      // Forks whose Brief the terminal's last answer left out of date: what to ask, and the answer
      // to reply to with only the Brief.
      briefAsks: BriefAsk[];
      notes: NotesIndex;
      // How the user decided on the main fork's requests since the session last heard.
      requestOutcomes?: string;
    }
  | { status: 'timeout' }
  | { status: 'detached' }
  | { status: 'deleted' };
