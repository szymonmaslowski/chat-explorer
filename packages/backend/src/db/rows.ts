import type { ForkBrief } from '@chat-explorer/shared/brief.js';
import type { ClaudeModel } from '@chat-explorer/shared/models.js';
import type { RegistryName } from '@chat-explorer/shared/network.js';
import type {
  ActionRequest,
  AutonomousArea,
  RequestDecider,
  RequestDraft,
  RequestItem,
  RequestOrigin,
  RequestStatus,
} from '@chat-explorer/shared/requests.js';
import type {
  Activity,
  ActivityKind,
  Bookmark,
  ChatDefaultPage,
  Comment,
  CommentStatus,
  CommentType,
  BoardColumn,
  Exploration,
  FileKind,
  Fork,
  ForkAwareness,
  ForkKind,
  ForkRun,
  Message,
  MessageFile,
  MessageKind,
  MessageSender,
  MessageSource,
  Note,
  NoteAuthor,
  NoteGroup,
  QueuedSubmission,
  Role,
  RunStatus,
} from '@chat-explorer/shared/types.js';

export interface ExplorationRow {
  id: string;
  title: string;
  summary: string;
  created_at: number;
  updated_at: number;
  attached_session_id: string | null;
  attached_shim_id: string | null;
  attached_seen_at: number | null;
  model: ClaudeModel;
  default_page: ChatDefaultPage;
  brief_instructions: string;
  board_columns: string;
  background_session_id: string | null;
  archived_at: number | null;
  deleted_at: number | null;
}

export interface ForkRow {
  id: string;
  exploration_id: string;
  parent_fork_id: string | null;
  base_message_id: string | null;
  origin_comment_id: string | null;
  tip_message_id: string | null;
  kind: ForkKind;
  summary: string;
  awareness: ForkAwareness;
  coding: number;
  allowed_hosts: string;
  model: ClaudeModel | null;
  registries: string;
  credentials: string;
  coordination: number;
  autonomous: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  collapsed: number;
  needs_summary: number;
  board_column_id: string | null;
  board_position: number;
  brief_instructions: string;
  notices: string | null;
}

export interface MessageRow {
  id: string;
  exploration_id: string;
  fork_id: string;
  parent_id: string | null;
  role: Role;
  content: string;
  source: MessageSource;
  kind: MessageKind;
  sender: MessageSender | null;
  created_at: number;
  read_at: number | null;
  read_marked_at: number | null;
}

export interface CommentRow {
  id: string;
  exploration_id: string;
  message_id: string;
  view_fork_id: string;
  quote: string;
  start_offset: number;
  end_offset: number;
  body: string;
  edit_body: string | null;
  type: CommentType;
  status: CommentStatus;
  submission_id: string | null;
  reply_message_id: string | null;
  created_fork_id: string | null;
  note_group_id: string | null;
  created_note_id: string | null;
  fork_group_id: string | null;
  drafted_by_fork_id: string | null;
  selected: number;
  board_column_choice: string | null;
  created_at: number;
  updated_at: number;
}

export interface FileRow {
  id: string;
  exploration_id: string | null;
  submission_id: string | null;
  message_id: string | null;
  name: string;
  kind: FileKind;
  media_type: string;
  size: number;
  path: string;
  draft_fork_id: string | null;
  comment_id: string | null;
  width: number | null;
  height: number | null;
  created_at: number;
}

export interface ReplyDraftRow {
  fork_id: string;
  exploration_id: string;
  text: string;
  new_fork: number;
  board_column_choice: string | null;
  updated_at: number;
}

export interface NoteGroupRow {
  id: string;
  exploration_id: string;
  name: string;
  checklist: number;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface NoteRow {
  id: string;
  exploration_id: string;
  group_id: string;
  topic: string | null;
  description: string;
  checked: number;
  position: number;
  source_fork_id: string | null;
  source_message_id: string | null;
  source_quote: string | null;
  source_start_offset: number | null;
  source_end_offset: number | null;
  source_comment_id: string | null;
  created_by: NoteAuthor;
  created_at: number;
  updated_at: number;
  updated_device: string | null;
  category: string | null;
}

export interface ForkRunRow {
  fork_id: string;
  exploration_id: string;
  engine: string;
  session_id: string | null;
  session_copy_from: string | null;
  cut_at_entry_id: string | null;
  input_cursor: string | null;
  lease_id: string | null;
  runner_id: string | null;
  lease_expires_at: number | null;
  tools_token: string | null;
  others_seen_rowid: number | null;
  stop_requested: number;
  cut_off: number;
  attempt: number;
  failed_attempts: number;
  status: RunStatus;
  status_detail: string | null;
  model: string | null;
  context_tokens: number | null;
  context_window: number | null;
  too_long_brief: string | null;
  too_long_brief_length: number | null;
  workspace_copy_from: string | null;
  workspace_size_bytes: number | null;
  workspace_measured_at: number | null;
  updated_at: number;
}

export interface ForkBriefRow {
  fork_id: string;
  text: string;
  updated_at: number;
  covers_message_id: string | null;
  written_at: number;
  written_message_id: string | null;
}

export interface ActivityRow {
  id: string;
  exploration_id: string;
  fork_id: string;
  after_message_id: string;
  attempt: number;
  kind: ActivityKind;
  text: string;
  result: string | null;
  interrupted: number;
  created_at: number;
}

export interface BookmarkRow {
  id: string;
  exploration_id: string;
  fork_id: string;
  message_id: string;
  quote: string;
  start_offset: number;
  end_offset: number;
  created_at: number;
}

export interface SubmissionRow {
  id: string;
  exploration_id: string;
  fork_id: string;
  global_message: string;
  new_fork: number;
  board_column_choice: string | null;
  status: 'queued' | 'delivered';
  created_at: number;
  delivered_at: number | null;
}

export const toExploration = (row: ExplorationRow): Exploration => ({
  id: row.id,
  title: row.title,
  summary: row.summary,
  model: row.model,
  defaultPage: row.default_page,
  briefInstructions: row.brief_instructions,
  boardColumns: JSON.parse(row.board_columns) as BoardColumn[],
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  archivedAt: row.archived_at,
  deletedAt: row.deleted_at,
});

export const toFork = (row: ForkRow): Fork => ({
  id: row.id,
  explorationId: row.exploration_id,
  parentForkId: row.parent_fork_id,
  baseMessageId: row.base_message_id,
  originCommentId: row.origin_comment_id,
  tipMessageId: row.tip_message_id,
  kind: row.kind,
  summary: row.summary,
  awareness: row.awareness,
  coding: row.coding === 1,
  network: {
    hosts: JSON.parse(row.allowed_hosts) as string[],
    registries: JSON.parse(row.registries) as RegistryName[],
    credentials: JSON.parse(row.credentials) as string[],
  },
  model: row.model,
  coordination: row.coordination === 1,
  autonomous: JSON.parse(row.autonomous) as AutonomousArea[],
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  archivedAt: row.archived_at,
  collapsed: row.collapsed === 1,
  needsSummary: row.needs_summary === 1,
  boardColumnId: row.board_column_id,
  boardPosition: row.board_position,
  briefInstructions: row.brief_instructions,
});

export const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  explorationId: row.exploration_id,
  forkId: row.fork_id,
  parentId: row.parent_id,
  role: row.role,
  content: row.content,
  source: row.source,
  kind: row.kind,
  sender: row.sender,
  createdAt: row.created_at,
  readAt: row.read_at,
});

export const toComment = (row: CommentRow): Comment => ({
  id: row.id,
  explorationId: row.exploration_id,
  messageId: row.message_id,
  viewForkId: row.view_fork_id,
  quote: row.quote,
  startOffset: row.start_offset,
  endOffset: row.end_offset,
  body: row.body,
  editBody: row.edit_body,
  type: row.type,
  status: row.status,
  submissionId: row.submission_id,
  replyMessageId: row.reply_message_id,
  createdForkId: row.created_fork_id,
  noteGroupId: row.note_group_id,
  createdNoteId: row.created_note_id,
  forkGroupId: row.fork_group_id,
  draftedByForkId: row.drafted_by_fork_id,
  selected: row.selected === 1,
  boardColumnChoice: row.board_column_choice,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toMessageFile = (row: FileRow): MessageFile => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  mediaType: row.media_type,
  size: row.size,
  submissionId: row.submission_id,
  messageId: row.message_id,
  commentId: row.comment_id,
  width: row.width,
  height: row.height,
  createdAt: row.created_at,
});

export const toQueuedSubmission = (row: SubmissionRow): QueuedSubmission => ({
  id: row.id,
  explorationId: row.exploration_id,
  forkId: row.fork_id,
  globalMessage: row.global_message,
  newFork: row.new_fork === 1,
  boardColumnChoice: row.board_column_choice,
  createdAt: row.created_at,
});

export const toNoteGroup = (row: NoteGroupRow): NoteGroup => ({
  id: row.id,
  explorationId: row.exploration_id,
  name: row.name,
  checklist: row.checklist === 1,
  position: row.position,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toNote = (row: NoteRow): Note => ({
  id: row.id,
  explorationId: row.exploration_id,
  groupId: row.group_id,
  topic: row.topic,
  description: row.description,
  category: row.category,
  checked: row.checked === 1,
  position: row.position,
  sourceForkId: row.source_fork_id,
  sourceMessageId: row.source_message_id,
  sourceQuote: row.source_quote,
  sourceCommentId: row.source_comment_id,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toBookmark = (row: BookmarkRow): Bookmark => ({
  id: row.id,
  explorationId: row.exploration_id,
  forkId: row.fork_id,
  messageId: row.message_id,
  quote: row.quote,
  startOffset: row.start_offset,
  endOffset: row.end_offset,
  createdAt: row.created_at,
});

export const shimRunnerId = (shimId: string) => `shim:${shimId}`;
export const isShimRunnerId = (runnerId: string | null) => runnerId?.startsWith('shim:') ?? false;

export const toForkRun = (row: ForkRunRow): ForkRun => ({
  forkId: row.fork_id,
  explorationId: row.exploration_id,
  status: row.status,
  statusDetail: row.status_detail,
  attempt: row.attempt,
  heldByTerminal: row.lease_id !== null && isShimRunnerId(row.runner_id),
  handledUpTo: row.input_cursor,
  model: row.model,
  contextTokens: row.context_tokens,
  contextWindow: row.context_window,
  tooLongBrief:
    row.too_long_brief === null
      ? null
      : {
          text: row.too_long_brief,
          length: row.too_long_brief_length ?? row.too_long_brief.length,
        },
  workspaceSize:
    row.workspace_size_bytes === null || row.workspace_measured_at === null
      ? null
      : { bytes: row.workspace_size_bytes, measuredAt: row.workspace_measured_at },
  // Kept in memory by the run store, which adds them where it knows them.
  backgroundTasks: [],
  updatedAt: row.updated_at,
});

export const toForkBrief = (row: ForkBriefRow): ForkBrief => ({
  forkId: row.fork_id,
  text: row.text,
  updatedAt: row.updated_at,
  coversMessageId: row.covers_message_id,
  writtenAt: row.written_at,
  writtenMessageId: row.written_message_id,
});

export const toActivity = (row: ActivityRow): Activity => ({
  id: row.id,
  explorationId: row.exploration_id,
  forkId: row.fork_id,
  afterMessageId: row.after_message_id,
  attempt: row.attempt,
  kind: row.kind,
  text: row.text,
  result: row.result,
  interrupted: row.interrupted === 1,
  createdAt: row.created_at,
});

export interface ActionRequestRow {
  id: string;
  exploration_id: string;
  fork_id: string;
  after_message_id: string | null;
  requested_by: RequestOrigin;
  items: string;
  status: RequestStatus;
  decided_by: RequestDecider | null;
  decided_at: number | null;
  reason: string | null;
  allowed_areas: string;
  deferred: number;
  draft: string | null;
  reported_at: number | null;
  created_at: number;
  updated_at: number;
}

export const toActionRequest = (row: ActionRequestRow): ActionRequest => ({
  id: row.id,
  explorationId: row.exploration_id,
  forkId: row.fork_id,
  afterMessageId: row.after_message_id,
  requestedBy: row.requested_by,
  items: JSON.parse(row.items) as RequestItem[],
  status: row.status,
  decidedBy: row.decided_by,
  decidedAt: row.decided_at,
  reason: row.reason,
  allowedAreas: JSON.parse(row.allowed_areas) as AutonomousArea[],
  deferred: row.deferred === 1,
  draft: row.draft === null ? null : (JSON.parse(row.draft) as RequestDraft),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
