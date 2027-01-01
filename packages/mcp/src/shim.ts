import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createDaemonClient, DaemonError } from '@chat-explorer/shared/http.js';
import type { Config } from '@chat-explorer/shared/config.js';
import { DaemonStartError } from '@chat-explorer/shared/health.js';
import type { ArrangeBoardInput, ExplorationListItem } from '@chat-explorer/shared/types.js';
import { briefInstructionsMaxLength } from '@chat-explorer/shared/brief.js';
import { claudeModels } from '@chat-explorer/shared/models.js';
import { registryNames } from '@chat-explorer/shared/network.js';
import { furtherPartRule, updateRule } from '@chat-explorer/shared/updates.js';
import {
  noteRequestNote,
  requestToolDescriptions,
  requestToolFields,
} from '@chat-explorer/shared/request-tools.js';
import {
  listRequestsDescription,
  listRequestsFields,
  listRequestsLimit,
  readRequestsLimit,
  requestStatuses,
  type RequestStatus,
} from '@chat-explorer/shared/requests.js';
import {
  readNotesDescription,
  readNotesLimit,
  searchNotesDescription,
} from '@chat-explorer/shared/note-tools.js';
import {
  type FeedbackResult,
  type ForkMapEntry,
  type ForkRead,
  type NotesFound,
  type NotesList,
  type NotesRead,
} from '@chat-explorer/shared/protocol.js';

const heartbeatIntervalMs = 15_000;
// Node's fetch gives up waiting for response headers after 300 s, so long-polls stay below that.
const feedbackRoundMs = 240_000;
// The plugin gives this server a 24 h tool timeout; returning earlier avoids a hard failure.
const defaultFeedbackTimeoutSeconds = 23 * 60 * 60;
// Claude follows an instruction in the result better than one from the skill read long before,
// and a session that drops the loop leaves the user's messages queued.
const keepListening =
  'Call await_feedback again now. Keep listening until the user interrupts you in the terminal.';

// The command running the shim starts the daemon and opens the browser for it, so the shim reaches
// the daemon only over HTTP.
export interface ShimOptions {
  config: Config;
  version: string;
  openUrl: (url: string) => void;
  ensureDaemon: () => Promise<unknown>;
}

interface Attachment {
  explorationId: string;
  sessionId: string;
}

const json = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});

const failure = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

export function createShim(options: ShimOptions) {
  const shimId = randomUUID();
  const request = createDaemonClient(options.config.baseUrl);
  let attachment: Attachment | null = null;
  let daemonReady: Promise<unknown> | null = null;
  let heartbeat: NodeJS.Timeout | null = null;

  const ensureReady = async () => {
    daemonReady ??= options.ensureDaemon();
    try {
      await daemonReady;
    } catch (error) {
      daemonReady = null;
      throw error;
    }
    heartbeat ??= setInterval(() => {
      request('/api/internal/heartbeat', { json: { shimId } }).catch(() => {});
    }, heartbeatIntervalMs);
  };

  const requireAttachment = () => {
    if (!attachment) {
      throw new DaemonError(
        'detached',
        'This session is not attached to an exploration. Call start_exploration or attach_exploration first.',
        409,
      );
    }
    return attachment;
  };

  // Reads name the session, so the daemon serves only the chat it is attached to.
  const read = <Result>(path: string, params: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams({ shimId });
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, value);
    }
    return request<Result>(`${path}?${query}`);
  };

  const tool =
    <Args>(handler: (args: Args, signal: AbortSignal) => Promise<CallToolResult>) =>
    async (args: Args, extra: { signal: AbortSignal }) => {
      try {
        await ensureReady();
        return await handler(args, extra.signal);
      } catch (error) {
        if (error instanceof DaemonError || error instanceof DaemonStartError) {
          return failure(error.message);
        }
        throw error;
      }
    };

  const server = new McpServer({ name: 'chat-explorer', version: options.version });

  server.registerTool(
    'start_exploration',
    {
      description:
        'Start a new chat-explorer exploration from the current conversation, attach this session to it and open it in the browser.',
      inputSchema: {
        sessionId: z.string().describe('The Claude Code session id'),
        transcriptPath: z
          .string()
          .optional()
          .describe('Transcript JSONL to import. Found from sessionId when omitted.'),
        title: z.string().optional().describe('A short title for the exploration'),
      },
    },
    tool(
      async (args: {
        sessionId: string;
        transcriptPath?: string | undefined;
        title?: string | undefined;
      }) => {
        const { localUrl, ...started } = await request<{
          explorationId: string;
          mainForkId: string;
          url: string;
          localUrl: string;
        }>('/api/internal/explorations', { json: { shimId, ...args } });
        attachment = { explorationId: started.explorationId, sessionId: args.sessionId };
        options.openUrl(localUrl);
        return json(started);
      },
    ),
  );

  server.registerTool(
    'attach_exploration',
    {
      description:
        'Attach this session to an existing exploration so it can answer there. Fails if another live session holds it, unless takeover is true.',
      inputSchema: {
        explorationId: z.string(),
        sessionId: z.string().describe('The Claude Code session id'),
        takeover: z.boolean().optional().describe('Move the exploration away from another session'),
      },
    },
    tool(
      async ({
        explorationId,
        sessionId,
        takeover,
      }: {
        explorationId: string;
        sessionId: string;
        takeover?: boolean | undefined;
      }) => {
        const { localUrl, ...attached } = await request<{
          url: string;
          localUrl: string;
          forks: ForkMapEntry[];
        }>(`/api/internal/explorations/${explorationId}/attach`, {
          json: { shimId, sessionId, takeover: takeover ?? false },
        });
        attachment = { explorationId, sessionId };
        options.openUrl(localUrl);
        return json(attached);
      },
    ),
  );

  server.registerTool(
    'list_explorations',
    { description: 'List all explorations, newest first.', inputSchema: {} },
    tool(async () => {
      const explorations = await request<ExplorationListItem[]>('/api/explorations');
      return json(
        explorations.map(({ id, title, summary, forkCount, updatedAt, sessionStatus }) => ({
          id,
          title,
          summary,
          forkCount,
          updatedAt: new Date(updatedAt).toISOString(),
          sessionStatus,
        })),
      );
    }),
  );

  server.registerTool(
    'get_map',
    {
      description:
        "Get the attached exploration's fork tree: each fork with its parent, summary, message count, whether it awaits an answer, whether it is archived, when it last got a message, a summary or a settings change (updatedAt), its settings (coding, model, hosts, registries, credentials; a null model follows the chat's) and its run: who answers it (heldByTerminal), status (idle, working, waiting_limit, waiting_memory, failed), model and context use. No message bodies.",
      inputSchema: {},
    },
    tool(async () => {
      const { explorationId } = requireAttachment();
      return json(
        await read<{ forks: ForkMapEntry[] }>(`/api/internal/explorations/${explorationId}/map`),
      );
    }),
  );

  server.registerTool(
    'read_fork',
    {
      description:
        "Read a fork's path from the root to its newest message, with its Brief (null when it has none): writtenAt and writtenMessageId say when its text was written, and updatedAt and coversMessageId when it was last confirmed unchanged. Answer a fork only from this path.",
      inputSchema: {
        forkId: z.string(),
        limit: z.number().int().positive().optional().describe('Return only the newest messages'),
        maxChars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'Cut each message at this many characters, marked truncated. 0 or none: no cut',
          ),
      },
    },
    tool(
      async ({
        forkId,
        limit,
        maxChars,
      }: {
        forkId: string;
        limit?: number | undefined;
        maxChars?: number | undefined;
      }) => {
        requireAttachment();
        return json(
          await read<ForkRead>(`/api/internal/forks/${forkId}`, {
            limit: limit ? String(limit) : undefined,
            maxChars: maxChars ? String(maxChars) : undefined,
          }),
        );
      },
    ),
  );

  // Requests wait for the user's approval on a card in the main fork, as the runner's do.
  const askFor = (tool: string, args: object) => {
    const { explorationId } = requireAttachment();
    return request(`/api/internal/explorations/${explorationId}/requests`, {
      json: { shimId, tool, args },
    });
  };
  const settingsShape = {
    aware: z.boolean().optional().describe(requestToolFields.aware),
    coding: z.boolean().optional().describe(requestToolFields.coding),
    model: z.enum(claudeModels).nullable().optional().describe(requestToolFields.model),
    hosts: z.array(z.string()).optional().describe(requestToolFields.hosts),
    registries: z.array(z.enum(registryNames)).optional().describe(requestToolFields.registries),
    credentials: z.array(z.string()).optional().describe(requestToolFields.credentials),
    briefInstructions: z
      .string()
      .max(briefInstructionsMaxLength)
      .optional()
      .describe(requestToolFields.briefInstructions),
  };
  const settingsArgs = z.object(settingsShape);
  type SettingsArgs = z.infer<typeof settingsArgs>;

  server.registerTool(
    'request_fork',
    {
      description: requestToolDescriptions.request_fork,
      inputSchema: {
        title: z.string().min(1).describe(requestToolFields.title),
        brief: z.string().min(1).describe(requestToolFields.brief),
        parentForkId: z.string().optional().describe(requestToolFields.parentForkId),
        baseMessageId: z.string().optional().describe(requestToolFields.baseMessageId),
        ...settingsShape,
      },
    },
    tool(
      async (
        args: {
          title: string;
          brief: string;
          parentForkId?: string | undefined;
          baseMessageId?: string | undefined;
        } & SettingsArgs,
      ) => json(await askFor('request_fork', args)),
    ),
  );

  server.registerTool(
    'request_message',
    {
      description: requestToolDescriptions.request_message,
      inputSchema: { forkId: z.string(), text: z.string().min(1) },
    },
    tool(async (args: { forkId: string; text: string }) =>
      json(await askFor('request_message', args)),
    ),
  );

  server.registerTool(
    'request_fork_settings',
    {
      description: requestToolDescriptions.request_fork_settings,
      inputSchema: {
        forkId: z.string(),
        title: z.string().optional().describe(requestToolFields.title),
        ...settingsShape,
      },
    },
    tool(async (args: { forkId: string; title?: string | undefined } & SettingsArgs) =>
      json(await askFor('request_fork_settings', args)),
    ),
  );

  server.registerTool(
    'request_fork_archive',
    {
      description: requestToolDescriptions.request_fork_archive,
      inputSchema: {
        forkId: z.string(),
        archived: z.boolean().optional().describe(requestToolFields.archived),
      },
    },
    tool(async (args: { forkId: string; archived?: boolean | undefined }) =>
      json(await askFor('request_fork_archive', args)),
    ),
  );

  server.registerTool(
    'add_message',
    {
      description: `Write a message into a fork. A reply (kind 'reply', the default) answers the fork's last user message: inReplyTo is required and must be that message (the inReplyTo value from await_feedback). ${furtherPartRule} To answer a Brief ask from await_feedback, use its inReplyTo, your own last answer, with only the <brief> block or <brief-unchanged/>: nothing is posted, and the Brief is kept. An update (kind 'update') is a message nobody asked for, such as the result of a timer or a finished background task: it takes no inReplyTo, goes after whatever the fork ends with, and needs no reply. ${updateRule}`,
      inputSchema: {
        forkId: z.string(),
        kind: z
          .enum(['reply', 'update'])
          .optional()
          .describe("'reply' (the default) answers a user message; 'update' answers nothing"),
        inReplyTo: z
          .string()
          .optional()
          .describe("Required for a reply: the fork's last user message. Not given for an update."),
        content: z.string().min(1).describe('The message in markdown'),
      },
    },
    tool(
      async ({
        forkId,
        kind = 'reply',
        inReplyTo,
        content,
      }: {
        forkId: string;
        kind?: 'reply' | 'update' | undefined;
        inReplyTo?: string | undefined;
        content: string;
      }) => {
        requireAttachment();
        return json(
          await request(`/api/internal/forks/${forkId}/messages`, {
            json: { shimId, kind, inReplyTo, content },
          }),
        );
      },
    ),
  );

  server.registerTool(
    'update_fork',
    {
      description: 'Set the one-line summary shown for a fork on the map.',
      inputSchema: { forkId: z.string(), summary: z.string() },
    },
    tool(async ({ forkId, summary }: { forkId: string; summary: string }) => {
      requireAttachment();
      return json(
        await request(`/api/internal/forks/${forkId}`, {
          method: 'PATCH',
          json: { shimId, summary },
        }),
      );
    }),
  );

  server.registerTool(
    'update_exploration',
    {
      description: 'Set the title and summary of the attached exploration.',
      inputSchema: { title: z.string().optional(), summary: z.string().optional() },
    },
    tool(
      async ({ title, summary }: { title?: string | undefined; summary?: string | undefined }) => {
        const { explorationId } = requireAttachment();
        return json(
          await request(`/api/internal/explorations/${explorationId}`, {
            method: 'PATCH',
            json: { shimId, title, summary },
          }),
        );
      },
    ),
  );

  server.registerTool(
    'list_notes',
    {
      description:
        "The attached exploration's notes as an index: each group with its notes' ids, topics, text length and last change, without their text. Read the text of the notes you need with read_notes, or find notes by their words with search_notes.",
      inputSchema: { groupId: z.string().optional().describe('Only this group') },
    },
    tool(async ({ groupId }: { groupId?: string | undefined }) => {
      const { explorationId } = requireAttachment();
      return json(
        await read<NotesList>(`/api/internal/explorations/${explorationId}/notes`, { groupId }),
      );
    }),
  );

  server.registerTool(
    'read_notes',
    {
      description: `${readNotesDescription} Notes that would make the result too long come back in notShown, to read in another call.`,
      inputSchema: { noteIds: z.array(z.string()).min(1).max(readNotesLimit) },
    },
    tool(async ({ noteIds }: { noteIds: string[] }) => {
      const { explorationId } = requireAttachment();
      return json(
        await read<NotesRead>(`/api/internal/explorations/${explorationId}/notes/read`, {
          ids: noteIds.join(','),
        }),
      );
    }),
  );

  server.registerTool(
    'search_notes',
    {
      description: searchNotesDescription,
      inputSchema: { query: z.string().min(1) },
    },
    tool(async ({ query }: { query: string }) => {
      const { explorationId } = requireAttachment();
      return json(
        await read<NotesFound>(`/api/internal/explorations/${explorationId}/notes/search`, {
          q: query,
        }),
      );
    }),
  );

  server.registerTool(
    'add_note_group',
    {
      description: `Create a note group in the attached exploration. A checklist group lets the user tick its notes, as for a shopping list. The result names the group's id, so notes can go into it in the same card. ${noteRequestNote}`,
      inputSchema: {
        name: z.string().optional().describe('Defaults to General, or Group N'),
        checklist: z.boolean().optional(),
      },
    },
    tool(
      async ({
        name,
        checklist,
      }: {
        name?: string | undefined;
        checklist?: boolean | undefined;
      }) => {
        return json(await askFor('add_note_group', { name, checklist }));
      },
    ),
  );

  server.registerTool(
    'add_notes',
    {
      description: `Add notes to a group, at the end of the group (or of their category) in the order given. Each needs a topic (a short title) or a description (markdown), and may name a category: a section of the group, shown as a heading above its notes. Pass sourceMessageId, the inReplyTo of the request that asked for them, so each note links back to it. ${noteRequestNote}`,
      inputSchema: {
        groupId: z.string(),
        notes: z
          .array(
            z.object({
              topic: z.string().optional(),
              description: z.string().optional(),
              category: z.string().optional(),
            }),
          )
          .min(1),
        sourceMessageId: z.string().optional(),
      },
    },
    tool(
      async (args: {
        groupId: string;
        notes: {
          topic?: string | undefined;
          description?: string | undefined;
          category?: string | undefined;
        }[];
        sourceMessageId?: string | undefined;
      }) => {
        return json(await askFor('add_notes', args));
      },
    ),
  );

  server.registerTool(
    'update_note',
    {
      description: `Change a note's topic, description or category (null removes it), or tick it (checked) in a checklist group. ${noteRequestNote} For a note in notesNeedingTopic, use set_note_topic.`,
      inputSchema: {
        noteId: z.string(),
        topic: z.string().optional(),
        description: z.string().optional(),
        category: z.string().nullable().optional(),
        checked: z.boolean().optional(),
      },
    },
    tool(
      async ({
        noteId,
        ...changes
      }: {
        noteId: string;
        topic?: string | undefined;
        description?: string | undefined;
        category?: string | null | undefined;
        checked?: boolean | undefined;
      }) => {
        return json(await askFor('update_note', { noteId, ...changes }));
      },
    ),
  );

  server.registerTool(
    'set_note_topic',
    {
      description:
        'Write the topic of a note in notesNeedingTopic, which has none: under 60 characters, drawn from its description. Needs no approval. It refuses a note that already has a topic; change that with update_note.',
      inputSchema: { noteId: z.string(), topic: z.string().min(1) },
    },
    tool(async ({ noteId, topic }: { noteId: string; topic: string }) => {
      requireAttachment();
      return json(
        await request(`/api/internal/notes/${noteId}/topic`, { json: { shimId, topic } }),
      );
    }),
  );

  server.registerTool(
    'reorder_note',
    {
      description:
        'Move a note within its group: after another note of the same group, or to the top with afterNoteId null.',
      inputSchema: { noteId: z.string(), afterNoteId: z.string().nullable() },
    },
    tool(async ({ noteId, afterNoteId }: { noteId: string; afterNoteId: string | null }) => {
      requireAttachment();
      return json(
        await request(`/api/internal/notes/${noteId}/reorder`, {
          json: { shimId, afterNoteId },
        }),
      );
    }),
  );

  server.registerTool(
    'list_board',
    {
      description:
        'Read the board of forks: the columns left to right with their forks top to bottom, then the Ungrouped forks. The main fork is not on the board.',
      inputSchema: {},
    },
    tool(async () => {
      const { explorationId } = requireAttachment();
      return json(await read(`/api/internal/explorations/${explorationId}/board`));
    }),
  );

  server.registerTool(
    'list_requests',
    {
      description: listRequestsDescription,
      inputSchema: {
        status: z.enum(requestStatuses).optional().describe(listRequestsFields.status),
        forkId: z.string().optional().describe(listRequestsFields.forkId),
        limit: z
          .number()
          .int()
          .min(1)
          .max(listRequestsLimit)
          .optional()
          .describe(listRequestsFields.limit),
        requestIds: z
          .array(z.string())
          .min(1)
          .max(readRequestsLimit)
          .optional()
          .describe(listRequestsFields.requestIds),
      },
    },
    tool(
      async ({
        status,
        forkId,
        limit,
        requestIds,
      }: {
        status?: RequestStatus | undefined;
        forkId?: string | undefined;
        limit?: number | undefined;
        requestIds?: string[] | undefined;
      }) => {
        const { explorationId } = requireAttachment();
        return json(
          await read(`/api/internal/explorations/${explorationId}/requests`, {
            status,
            forkId,
            limit: limit ? String(limit) : undefined,
            ids: requestIds?.join(','),
          }),
        );
      },
    ),
  );

  server.registerTool(
    'arrange_board',
    {
      description: `Change the board of forks, one action at a time. Name a column by its id or its name. add_column needs \`name\`; rename_column needs \`column\` and \`name\`; delete_column needs \`column\` (its forks go to Ungrouped); move_column needs \`column\` and, to put it after another, \`afterColumn\` (null: first); move_fork needs \`forkId\` and \`column\` (null: Ungrouped) and puts the fork last in it, or after \`afterForkId\` (null: first). Archiving keeps a fork in its column. ${noteRequestNote}`,
      inputSchema: {
        action: z.enum([
          'add_column',
          'rename_column',
          'delete_column',
          'move_column',
          'move_fork',
        ]),
        column: z.string().nullable().optional(),
        name: z.string().optional(),
        afterColumn: z.string().nullable().optional(),
        forkId: z.string().optional(),
        afterForkId: z.string().nullable().optional(),
      },
    },
    tool(async (input: ArrangeBoardInput) => json(await askFor('arrange_board', input))),
  );

  server.registerTool(
    'rename_note_category',
    {
      description: `Rename a category of a note group for all its notes at once, or remove it with \`to\` null (the notes stay in the group). Renaming to a name already used there merges the two. ${noteRequestNote}`,
      inputSchema: { groupId: z.string(), from: z.string(), to: z.string().nullable() },
    },
    tool(async (args: { groupId: string; from: string; to: string | null }) =>
      json(await askFor('rename_note_category', args)),
    ),
  );

  server.registerTool(
    'reorder_note_group',
    {
      description:
        'Move a note group: after another group of the same chat, or to the start with afterGroupId null.',
      inputSchema: { groupId: z.string(), afterGroupId: z.string().nullable() },
    },
    tool(async ({ groupId, afterGroupId }: { groupId: string; afterGroupId: string | null }) => {
      requireAttachment();
      return json(
        await request(`/api/internal/note-groups/${groupId}/reorder`, {
          json: { shimId, afterGroupId },
        }),
      );
    }),
  );

  server.registerTool(
    'change_note_group',
    {
      description: `Move a note to another group of the same exploration. It goes first there. ${noteRequestNote}`,
      inputSchema: { noteId: z.string(), groupId: z.string() },
    },
    tool(async (args: { noteId: string; groupId: string }) =>
      json(await askFor('change_note_group', args)),
    ),
  );

  server.registerTool(
    'request_note_deletion',
    {
      description: `Ask to delete a note. Approving the card deletes it. ${noteRequestNote}`,
      inputSchema: { noteId: z.string() },
    },
    tool(async (args: { noteId: string }) => json(await askFor('request_note_deletion', args))),
  );

  server.registerTool(
    'await_feedback',
    {
      description:
        'Wait for the user to submit comments or messages in the browser. Returns every fork awaiting an answer, with its unanswered user messages, the notes that need a topic from you, and the note groups with their topics. On "timeout" call it again; on "detached" or "deleted" stop.',
      inputSchema: {
        timeoutSeconds: z.number().int().positive().optional(),
      },
    },
    tool(async ({ timeoutSeconds }: { timeoutSeconds?: number | undefined }, signal) => {
      const { explorationId } = requireAttachment();
      const deadline = Date.now() + (timeoutSeconds ?? defaultFeedbackTimeoutSeconds) * 1000;
      while (true) {
        const waitMs = Math.max(1, Math.min(feedbackRoundMs, deadline - Date.now()));
        const result = await request<FeedbackResult>(
          `/api/internal/explorations/${explorationId}/feedback`,
          { json: { shimId, waitMs }, signal },
        );
        if (result.status === 'detached' || result.status === 'deleted') attachment = null;
        if (result.status !== 'timeout') return json(result);
        if (Date.now() >= deadline || signal.aborted) {
          return json({ ...result, next: keepListening });
        }
      }
    }),
  );

  const close = async () => {
    if (heartbeat) clearInterval(heartbeat);
    if (daemonReady) await request('/api/internal/detach', { json: { shimId } }).catch(() => {});
  };

  return { server, close, shimId };
}

export async function runShim(options: ShimOptions) {
  const shim = createShim(options);
  const transport = new StdioServerTransport();
  const exit = () => {
    void shim.close().finally(() => process.exit(0));
  };
  transport.onclose = exit;
  process.stdin.on('end', exit);
  process.on('SIGTERM', exit);
  process.on('SIGINT', exit);
  await shim.server.connect(transport);
}
