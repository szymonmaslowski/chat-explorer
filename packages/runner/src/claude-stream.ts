import { toolSummary } from '@chat-explorer/shared/tool-summary.js';
import type { EngineEvent } from './engine.js';

// The parts of Claude Code's stream-json output the runner reads.
interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  // A tool call's id, which its result names as `tool_use_id`.
  id?: string;
  tool_use_id?: string;
  // A tool result's: its text, or blocks of it.
  content?: string | { type: string; text?: string }[];
  is_error?: boolean;
}

interface StreamUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  // How the request's new cache entries split by lifetime.
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

// A background task on the stream's task events: `task_id` and `description`, as the engine's SDK
// names them. No recorded stream holds these events yet, so the likely alternatives are read too.
interface StreamTask {
  task_id?: string;
  id?: string;
  description?: string;
  command?: string;
  summary?: string;
}

type StreamLine =
  | { type: 'system'; subtype: 'init'; session_id: string; model: string }
  | ({ type: 'system'; subtype: 'task_started' | 'task_notification' } & StreamTask)
  | {
      type: 'system';
      subtype: 'background_tasks_changed';
      tasks?: StreamTask[];
      background_tasks?: StreamTask[];
    }
  | {
      type: 'assistant';
      parent_tool_use_id: string | null;
      message: { id?: string; model: string; content: ContentBlock[]; usage?: StreamUsage };
    }
  | {
      type: 'result';
      result?: string;
      is_error: boolean;
      modelUsage?: Record<string, { contextWindow?: number }>;
    }
  // Tool results come back as the user's turn.
  | {
      type: 'user';
      parent_tool_use_id: string | null;
      message: { content: ContentBlock[] | string };
    }
  | { type: 'rate_limit_event'; rate_limit_info: { status: string; resetsAt?: number } }
  // Printed every 30 seconds while a foreground tool call runs.
  | { type: 'tool_progress' }
  | { type: 'other' };

const contextTokensOf = (usage: StreamUsage) =>
  (usage.input_tokens ?? 0) +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

const hourMs = 60 * 60_000;
const fiveMinutesMs = 5 * 60_000;

// The lifetime of the cache entries a request wrote.
// A request that only read the cache doesn't say.
const cacheLifetimeOf = (usage: StreamUsage) => {
  if ((usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) return hourMs;
  if ((usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0) return fiveMinutesMs;
  return null;
};

const taskOf = (task: StreamTask) => {
  const taskId = task.task_id ?? task.id;
  if (!taskId) return null;
  return { taskId, command: task.command ?? task.description ?? task.summary ?? '' };
};

// Turns one line of `claude -p --output-format stream-json --verbose` into runner events. Lines
// from subagents only add activity: their usage is not the fork's context.
export function parseClaudeStreamLine(raw: string): EngineEvent[] {
  let line: StreamLine;
  try {
    line = JSON.parse(raw) as StreamLine;
  } catch {
    return [];
  }
  switch (line.type) {
    case 'system':
      switch (line.subtype) {
        case 'init':
          return [{ type: 'session', sessionId: line.session_id, model: line.model }];
        case 'task_started': {
          const task = taskOf(line);
          return task ? [{ type: 'task-started', ...task }] : [];
        }
        case 'task_notification': {
          const task = taskOf(line);
          return task ? [{ type: 'task-ended', taskId: task.taskId }] : [];
        }
        case 'background_tasks_changed': {
          // The whole set replaces the runner's, so only a list read in full counts: a line in a
          // shape not understood says nothing, and the started and ended events keep the set.
          const listed = line.tasks ?? line.background_tasks;
          if (!Array.isArray(listed)) return [];
          const tasks = listed.map(taskOf);
          if (tasks.some((task) => task === null)) return [];
          return [{ type: 'tasks-changed', tasks: tasks.filter((task) => task !== null) }];
        }
        default:
          return [];
      }
    case 'assistant': {
      const events: EngineEvent[] = [];
      for (const block of line.message.content) {
        if (block.type === 'tool_use' && block.name) {
          events.push({
            type: 'tool',
            name: block.name,
            summary: toolSummary(block.name, block.input),
            ...(block.id && { id: block.id }),
          });
        }
        if (block.type === 'text' && block.text?.trim() && line.parent_tool_use_id === null) {
          events.push({ type: 'text', text: block.text });
        }
      }
      if (line.message.id && line.parent_tool_use_id === null) {
        events.push({ type: 'answer-part', answerId: line.message.id });
      }
      if (line.message.usage && line.parent_tool_use_id === null) {
        events.push({
          type: 'usage',
          model: line.message.model,
          contextTokens: contextTokensOf(line.message.usage),
          cacheLifetimeMs: cacheLifetimeOf(line.message.usage),
        });
      }
      return events;
    }
    case 'user': {
      if (line.parent_tool_use_id !== null || typeof line.message.content === 'string') return [];
      return line.message.content
        .filter((block) => block.type === 'tool_result')
        .map((block) => ({
          type: 'tool-result' as const,
          text:
            typeof block.content === 'string'
              ? block.content
              : (block.content ?? [])
                  .flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
                  .join('\n'),
          failed: block.is_error === true,
          ...(block.tool_use_id && { toolUseId: block.tool_use_id }),
        }));
    }
    case 'result': {
      const windows = Object.values(line.modelUsage ?? {}).map((usage) => usage.contextWindow ?? 0);
      return [
        {
          type: 'turn-finished',
          answer: line.result ?? '',
          failed: line.is_error,
          contextWindow: windows.length > 0 ? Math.max(...windows) : null,
        },
      ];
    }
    case 'tool_progress':
      return [{ type: 'heartbeat' }];
    case 'rate_limit_event':
      return line.rate_limit_info.status === 'allowed'
        ? []
        : [{ type: 'rate-limited', resetsAt: line.rate_limit_info.resetsAt ?? null }];
    default:
      return [];
  }
}

// A user message as `--input-format stream-json` expects it.
export const streamUserMessage = (text: string) =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
