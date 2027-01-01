import type { ContainerExit, FactoryPhaseRole } from '@chat-explorer/shared/factory.js';
import type { ClaudeModel, CompletionModel } from '@chat-explorer/shared/models.js';
import type { ScanResult } from '../scan/workspace-scan.mjs';
import type { Credential } from './access-config.js';

// What any engine reports while it works, in the runner's own terms, whatever its wire format.
export type EngineEvent =
  | { type: 'session'; sessionId: string; model: string }
  // `id`: the call's, which its result names as `toolUseId`, when the engine gives one.
  | { type: 'tool'; name: string; summary: string; id?: string }
  // What a tool call returned, as text; `failed` when the tool reported an error.
  | { type: 'tool-result'; text: string; failed: boolean; toolUseId?: string }
  | { type: 'text'; text: string }
  // `cacheLifetimeMs`: how long the provider keeps the request's prompt cache; null when unknown.
  | { type: 'usage'; model: string; contextTokens: number; cacheLifetimeMs: number | null }
  | { type: 'turn-finished'; answer: string; failed: boolean; contextWindow: number | null }
  | { type: 'rate-limited'; resetsAt: number | null }
  // A tool call is still running; nothing to show, but the turn is not stuck.
  | { type: 'heartbeat' }
  // A command the engine runs in the background, apart from its turns: it outlives the turn that
  // started it, and when it ends the engine starts a turn of its own to speak about it.
  | { type: 'task-started'; taskId: string; command: string }
  // The background tasks still running, all of them, as the engine lists them.
  | { type: 'tasks-changed'; tasks: { taskId: string; command: string }[] }
  | { type: 'task-ended'; taskId: string }
  // A block of an answer outside a subagent, with the answer's id: the turn's last answer is where
  // it ended in the session.
  | { type: 'answer-part'; answerId: string };

// The last answer of a turn as the stream showed it: its id, and how many blocks of it streamed.
export interface TurnAnswer {
  id: string;
  parts: number;
}

// What a container may reach through the proxy besides the model and the tools, as host:port,
// checked against the runner's config.
export interface HostPolicy {
  hosts: string[];
  // Allowed to resolve to an address on the user's own network.
  privateHosts: string[];
  // Masked in the proxy's logs: every hidden host of the runner's config, picked or not.
  hiddenHosts: string[];
}

export const noHosts: HostPolicy = { hosts: [], privateHosts: [], hiddenHosts: [] };

export interface EngineRunSpec {
  forkId: string;
  explorationId: string;
  model: ClaudeModel;
  // A new session gets this id; an existing one is resumed.
  sessionId: string;
  resume: boolean;
  // Resumes the session cut after this entry, into a new session: the engine reports its id.
  cutAtEntryId: string | null;
  // Commands and file writes in the fork's workspace; the runner's config allowed it.
  coding: boolean;
  // A factory run holds the workspace: the fork's own container gets it read-only.
  workspaceReadOnly: boolean;
  network: HostPolicy;
  // Credentials of the runner's config the fork picked, for a coding container only.
  credentials: Credential[];
  systemPrompt: string;
  // Job-scoped tools the engine reaches over MCP.
  toolsUrl: string;
  toolsToken: string;
}

// A factory phase: a bare agent on a coding fork's workspace, with no job tools, no token for them
// and no credentials, save the fork's signing key for the Builder.
export interface PhaseRunSpec {
  forkId: string;
  explorationId: string;
  role: FactoryPhaseRole;
  model: ClaudeModel;
  sessionId: string;
  resume: boolean;
  network: HostPolicy;
  // The fork's signing key, for the Builder's commits; never given to the Reviewer.
  signing: Credential | null;
  // Files written into the Reviewer's /tmp before it starts, by path under /tmp.
  tmpFiles: Record<string, string>;
}

// A scan of a coding fork's workspace for its factory run. `previous`: the repositories the run's
// last scan recorded, null for its first. `reviewed`: their heads the last review saw, null before
// any.
export interface ScanRequest {
  forkId: string;
  explorationId: string;
  previous: { path: string; head: string | null; base: string | null }[] | null;
  reviewed: { path: string; head: string | null }[] | null;
  startSnapshot: string | null;
}

// One live engine process for one fork. Messages can be sent while it works; it reads them at its
// next step.
export interface EngineRun {
  send(text: string): void;
  onEvent(listener: (event: EngineEvent) => void): void;
  // `exit`: for a phase's container, what the container runtime said of it before removing it.
  onExit(
    listener: (result: { code: number | null; error?: string; exit?: ContainerExit }) => void,
  ): void;
  stop(options?: { immediately?: boolean }): void;
  // The fork's allowed hosts changed: new connections follow the new list.
  allowHosts(network: HostPolicy): void;
}

// What an engine can do with a fork's saved sessions, which it keeps in its own way. Only reads
// happen while an engine runs on the session, as at a turn's end: two writers on one session
// corrupt it without an error.
export interface EngineSessions {
  // The id of the session's newest answer entry, read after a turn: where the turn ended and a
  // later run can cut it. Null when the session or its entries can't be found, or when the newest
  // answer entry isn't the end of `answer` yet.
  lastEntryId(forkId: string, sessionId: string, answer: TurnAnswer): string | null;
  // Gives another fork the session under the same id. Does nothing when it already has it.
  copy(fromForkId: string, toForkId: string, sessionId: string): void;
}

export interface Engine {
  start(spec: EngineRunSpec): EngineRun;
  // Missing from an engine that can't record entries, copy or cut sessions.
  sessions?: EngineSessions;
  // A single answer without tools or a session, for jobs like naming a note or writing a Brief. The
  // model defaults to the cheap one for small jobs.
  complete(prompt: string, options?: { model?: CompletionModel }): Promise<string>;
  // Brings back what the engine's containers go out through, if it stopped since the runner
  // started, and, given the run about to start, gets what its credentials need. Awaited before each
  // start and completion.
  ready?(spec?: EngineRunSpec): Promise<void>;
  // A factory phase, answered like a turn: the runner sends its message and reads its reply.
  // Resolves once a container of the phase's name left from before is gone and this one started.
  startPhase?(spec: PhaseRunSpec): EngineRun | Promise<EngineRun>;
  // What changed in a fork's workspace, read where nothing the workspace holds can reach the host.
  scanWorkspace?(request: ScanRequest): Promise<ScanResult>;
}
