// The tables a chat's data lives in, each with the kind of thing a change log row names and the
// column that identifies one.
const loggedTables = [
  { table: 'explorations', kind: 'exploration', key: 'id', chat: 'id' },
  { table: 'forks', kind: 'fork', key: 'id', chat: 'exploration_id' },
  { table: 'messages', kind: 'message', key: 'id', chat: 'exploration_id' },
  { table: 'comments', kind: 'comment', key: 'id', chat: 'exploration_id' },
  { table: 'submissions', kind: 'submission', key: 'id', chat: 'exploration_id' },
  { table: 'files', kind: 'file', key: 'id', chat: 'exploration_id' },
  { table: 'reply_drafts', kind: 'reply_draft', key: 'fork_id', chat: 'exploration_id' },
  { table: 'note_groups', kind: 'note_group', key: 'id', chat: 'exploration_id' },
  { table: 'notes', kind: 'note', key: 'id', chat: 'exploration_id' },
  { table: 'bookmarks', kind: 'bookmark', key: 'id', chat: 'exploration_id' },
  { table: 'fork_runs', kind: 'fork_run', key: 'fork_id', chat: 'exploration_id' },
  { table: 'activities', kind: 'activity', key: 'id', chat: 'exploration_id' },
] as const;

const nowMs = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

// Every write to a chat's data records a row in the same transaction, by trigger, so no write
// path can miss one. A row only names what changed; the current state is read when asked. A
// file that leaves a chat, or joins one, counts as deleted there and created in the other.
function loggedTriggers({
  table,
  kind,
  key,
  chat,
}: {
  table: string;
  kind: string;
  key: string;
  chat: string;
}) {
  const log = (row: 'NEW' | 'OLD', kind: string, key: string, chat: string, action: string) =>
    `INSERT INTO changes (exploration_id, kind, entity_id, action, created_at)
       SELECT ${row}.${chat}, '${kind}', ${row}.${key}, '${action}', ${nowMs}
       WHERE ${row}.${chat} IS NOT NULL;`;
  return `
  CREATE TRIGGER ${table}_logged_insert AFTER INSERT ON ${table} BEGIN
    ${log('NEW', kind, key, chat, 'created')}
  END;
  CREATE TRIGGER ${table}_logged_update AFTER UPDATE ON ${table} BEGIN
    ${log('OLD', kind, key, chat, 'deleted').replace('WHERE', `WHERE OLD.${chat} IS NOT NEW.${chat} AND`)}
    ${log('NEW', kind, key, chat, 'updated').replace('WHERE', `WHERE OLD.${chat} IS NEW.${chat} AND`)}
    ${log('NEW', kind, key, chat, 'created').replace('WHERE', `WHERE OLD.${chat} IS NOT NEW.${chat} AND`)}
  END;
  CREATE TRIGGER ${table}_logged_delete AFTER DELETE ON ${table} BEGIN
    ${log('OLD', kind, key, chat, 'deleted')}
  END;`;
}

function changeLog() {
  const log = (row: 'NEW' | 'OLD', kind: string, key: string, chat: string, action: string) =>
    `INSERT INTO changes (exploration_id, kind, entity_id, action, created_at)
       SELECT ${row}.${chat}, '${kind}', ${row}.${key}, '${action}', ${nowMs}
       WHERE ${row}.${chat} IS NOT NULL;`;
  const triggers = loggedTables.map(
    ({ table, kind, key, chat }) => `
  CREATE TRIGGER ${table}_logged_insert AFTER INSERT ON ${table} BEGIN
    ${log('NEW', kind, key, chat, 'created')}
  END;
  CREATE TRIGGER ${table}_logged_update AFTER UPDATE ON ${table} BEGIN
    ${log('OLD', kind, key, chat, 'deleted').replace('WHERE', `WHERE OLD.${chat} IS NOT NEW.${chat} AND`)}
    ${log('NEW', kind, key, chat, 'updated').replace('WHERE', `WHERE OLD.${chat} IS NEW.${chat} AND`)}
    ${log('NEW', kind, key, chat, 'created').replace('WHERE', `WHERE OLD.${chat} IS NOT NEW.${chat} AND`)}
  END;
  CREATE TRIGGER ${table}_logged_delete AFTER DELETE ON ${table} BEGIN
    ${log('OLD', kind, key, chat, 'deleted')}
  END;`,
  );
  return `
  CREATE TABLE changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    exploration_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'updated', 'deleted')),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX changes_by_exploration ON changes (exploration_id, seq);
  CREATE INDEX changes_by_time ON changes (created_at);
  -- Rows up to the floor were deleted: a device that knows less loads the chat fresh.
  CREATE TABLE change_log (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    floor INTEGER NOT NULL
  );
  INSERT INTO change_log (id, floor) VALUES (1, 0);
  ${triggers.join('\n')}
  `;
}

export const migrations = [
  `
  CREATE TABLE explorations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    attached_session_id TEXT,
    attached_shim_id TEXT,
    attached_seen_at INTEGER
  );

  CREATE TABLE forks (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    parent_fork_id TEXT,
    base_message_id TEXT,
    origin_comment_id TEXT,
    tip_message_id TEXT,
    kind TEXT NOT NULL DEFAULT 'soft' CHECK (kind IN ('soft', 'hard')),
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX forks_by_exploration ON forks (exploration_id);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    fork_id TEXT NOT NULL,
    parent_id TEXT,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('import', 'live')),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_by_exploration ON messages (exploration_id);
  CREATE INDEX messages_by_fork ON messages (fork_id);

  CREATE TABLE submissions (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    fork_id TEXT NOT NULL,
    global_message TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('queued', 'delivered')),
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX submissions_by_exploration ON submissions (exploration_id, status);

  CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    view_fork_id TEXT NOT NULL,
    quote TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    body TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('inline', 'fork')),
    status TEXT NOT NULL CHECK (status IN ('draft', 'queued', 'submitted')),
    submission_id TEXT,
    reply_message_id TEXT,
    created_fork_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX comments_by_exploration ON comments (exploration_id);
  CREATE INDEX comments_by_reply ON comments (reply_message_id);
  `,
  `
  ALTER TABLE explorations ADD COLUMN model TEXT NOT NULL DEFAULT 'sonnet';
  ALTER TABLE explorations ADD COLUMN background_session_id TEXT;
  `,
  `
  ALTER TABLE explorations ADD COLUMN archived_at INTEGER;
  ALTER TABLE explorations ADD COLUMN deleted_at INTEGER;
  `,
  `
  ALTER TABLE submissions ADD COLUMN new_fork INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    exploration_id TEXT REFERENCES explorations (id) ON DELETE CASCADE,
    submission_id TEXT,
    message_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'text')),
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX files_by_exploration ON files (exploration_id);
  CREATE INDEX files_by_submission ON files (submission_id);
  `,
  `
  ALTER TABLE comments ADD COLUMN edit_body TEXT;
  ALTER TABLE files ADD COLUMN draft_fork_id TEXT;
  CREATE TABLE reply_drafts (
    fork_id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    new_fork INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE forks ADD COLUMN archived_at INTEGER;
  `,
  `
  CREATE TABLE note_groups (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    checklist INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX note_groups_by_exploration ON note_groups (exploration_id, position);

  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES note_groups (id) ON DELETE CASCADE,
    topic TEXT,
    description TEXT NOT NULL DEFAULT '',
    checked INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    source_fork_id TEXT,
    source_message_id TEXT,
    source_quote TEXT,
    source_start_offset INTEGER,
    source_end_offset INTEGER,
    source_comment_id TEXT,
    created_by TEXT NOT NULL CHECK (created_by IN ('user', 'claude')),
    deletion_requested_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX notes_by_exploration ON notes (exploration_id);
  CREATE INDEX notes_by_group ON notes (group_id, position);

  -- The first CHECK on type had no name, so it could not be dropped. Swapping the column once
  -- gives it a named one, which later types change with DROP and ADD CONSTRAINT.
  ALTER TABLE comments ADD COLUMN new_type TEXT NOT NULL DEFAULT 'inline'
    CONSTRAINT comment_type CHECK (new_type IN ('inline', 'fork', 'note'));
  UPDATE comments SET new_type = type;
  ALTER TABLE comments DROP COLUMN type;
  ALTER TABLE comments RENAME COLUMN new_type TO type;
  ALTER TABLE comments ADD COLUMN note_group_id TEXT
    REFERENCES note_groups (id) ON DELETE SET NULL;
  ALTER TABLE comments ADD COLUMN created_note_id TEXT REFERENCES notes (id) ON DELETE SET NULL;
  `,
  `
  -- Uploads shown in answers before answers kept them.
  UPDATE files SET
    message_id = (
      SELECT id FROM messages
      WHERE role = 'assistant' AND instr(content, '/api/files/' || files.id) > 0
    ),
    exploration_id = (
      SELECT exploration_id FROM messages
      WHERE role = 'assistant' AND instr(content, '/api/files/' || files.id) > 0
    )
  WHERE exploration_id IS NULL AND EXISTS (
    SELECT 1 FROM messages
    WHERE role = 'assistant' AND instr(content, '/api/files/' || files.id) > 0
  );
  `,
  `
  ALTER TABLE comments ADD COLUMN fork_group_id TEXT;
  `,
  `
  -- Claude's answers are unread until the reader has seen them; earlier ones count as seen.
  ALTER TABLE messages ADD COLUMN read_at INTEGER;
  UPDATE messages SET read_at = created_at;
  `,
  `
  CREATE TABLE bookmarks (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    fork_id TEXT NOT NULL REFERENCES forks (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    quote TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (fork_id, message_id, start_offset, end_offset)
  );
  CREATE INDEX bookmarks_by_exploration ON bookmarks (exploration_id);
  `,
  `
  -- The agent loop: per fork, the engine session, which user messages it has answered, the lease
  -- of the runner working on it, its status and its usage.
  CREATE TABLE fork_runs (
    fork_id TEXT PRIMARY KEY REFERENCES forks (id) ON DELETE CASCADE,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    engine TEXT NOT NULL DEFAULT 'claude-code',
    session_id TEXT,
    input_cursor TEXT,
    lease_id TEXT,
    runner_id TEXT,
    lease_expires_at INTEGER,
    attempt INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle'
      CHECK (status IN ('idle', 'answering', 'waiting_limit', 'failed')),
    status_detail TEXT,
    model TEXT,
    context_tokens INTEGER,
    context_window INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX fork_runs_by_exploration ON fork_runs (exploration_id);

  -- What Claude was doing during a turn, shown collapsed and never part of the fork's context.
  CREATE TABLE activities (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    fork_id TEXT NOT NULL REFERENCES forks (id) ON DELETE CASCADE,
    after_message_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('tool', 'text', 'progress')),
    text TEXT NOT NULL,
    interrupted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX activities_by_fork ON activities (fork_id, created_at);
  `,
  `
  -- The secret the engine sends to the job tools, valid while the lease it came with lasts.
  ALTER TABLE fork_runs ADD COLUMN tools_token TEXT;
  CREATE UNIQUE INDEX fork_runs_by_tools_token ON fork_runs (tools_token);
  `,
  `
  -- Whether a fork's engine hears about the chat's other forks, and how far it has heard.
  ALTER TABLE forks ADD COLUMN awareness TEXT NOT NULL DEFAULT 'aware'
    CHECK (awareness IN ('aware', 'separate'));
  ALTER TABLE fork_runs ADD COLUMN others_seen_rowid INTEGER;
  `,
  `
  -- The reader asked the runner to stop the fork's turn.
  ALTER TABLE fork_runs ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A released lease used to leave the fork marked as answering.
  UPDATE fork_runs SET status = 'idle' WHERE status = 'answering' AND lease_id IS NULL;
  `,
  `
  ALTER TABLE forks ADD COLUMN collapsed INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A fork split off another is named after its first message until Claude names it.
  ALTER TABLE forks ADD COLUMN needs_summary INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- The page a chat opens on: its map (or its one fork's conversation), or its notes.
  ALTER TABLE explorations ADD COLUMN default_page TEXT NOT NULL DEFAULT 'map'
    CHECK (default_page IN ('map', 'notes'));
  `,
  `
  -- The ids people see and copy name their kind: chat_…, fork_…, note_…. Every column pointing to
  -- one changes with it, so the foreign keys are checked once, at the end.
  PRAGMA defer_foreign_keys = ON;
  UPDATE explorations SET id = 'chat_' || id;
  UPDATE activities SET exploration_id = 'chat_' || exploration_id;
  UPDATE bookmarks SET exploration_id = 'chat_' || exploration_id;
  UPDATE comments SET exploration_id = 'chat_' || exploration_id;
  UPDATE files SET exploration_id = 'chat_' || exploration_id;
  UPDATE fork_runs SET exploration_id = 'chat_' || exploration_id;
  UPDATE forks SET exploration_id = 'chat_' || exploration_id;
  UPDATE messages SET exploration_id = 'chat_' || exploration_id;
  UPDATE note_groups SET exploration_id = 'chat_' || exploration_id;
  UPDATE notes SET exploration_id = 'chat_' || exploration_id;
  UPDATE reply_drafts SET exploration_id = 'chat_' || exploration_id;
  UPDATE submissions SET exploration_id = 'chat_' || exploration_id;

  UPDATE forks SET id = 'fork_' || id, parent_fork_id = 'fork_' || parent_fork_id;
  UPDATE activities SET fork_id = 'fork_' || fork_id;
  UPDATE bookmarks SET fork_id = 'fork_' || fork_id;
  UPDATE comments SET view_fork_id = 'fork_' || view_fork_id,
    created_fork_id = 'fork_' || created_fork_id;
  UPDATE files SET draft_fork_id = 'fork_' || draft_fork_id;
  UPDATE fork_runs SET fork_id = 'fork_' || fork_id;
  UPDATE messages SET fork_id = 'fork_' || fork_id;
  UPDATE notes SET source_fork_id = 'fork_' || source_fork_id;
  UPDATE reply_drafts SET fork_id = 'fork_' || fork_id;
  UPDATE submissions SET fork_id = 'fork_' || fork_id;

  UPDATE notes SET id = 'note_' || id;
  UPDATE comments SET created_note_id = 'note_' || created_note_id;
  `,
  `
  ALTER TABLE files ADD COLUMN comment_id TEXT;
  CREATE INDEX files_by_comment ON files (comment_id);
  `,
  `
  ALTER TABLE files ADD COLUMN width INTEGER;
  ALTER TABLE files ADD COLUMN height INTEGER;
  `,
  changeLog(),
  `
  -- When a read mark was last set on the device that set it, so the newest of two marks wins.
  ALTER TABLE messages ADD COLUMN read_marked_at INTEGER;
  -- Which device made a note's last edit, so an edit from another device made meanwhile is seen.
  ALTER TABLE notes ADD COLUMN updated_device TEXT;
  `,
  `
  ALTER TABLE forks ADD COLUMN coding INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A JSON array of host:port entries.
  ALTER TABLE forks ADD COLUMN allowed_hosts TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE forks ADD COLUMN registries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A JSON array of registry names, one checkbox each, in place of one switch for all of them.
  ALTER TABLE forks ADD COLUMN new_registries TEXT NOT NULL DEFAULT '[]';
  UPDATE forks SET new_registries = '["npm","pypi","rust","go"]' WHERE registries = 1;
  ALTER TABLE forks DROP COLUMN registries;
  ALTER TABLE forks RENAME COLUMN new_registries TO registries;
  `,
  `
  -- A coding fork can wait for Docker's memory.
  ALTER TABLE fork_runs ADD COLUMN new_status TEXT NOT NULL DEFAULT 'idle'
    CHECK (new_status IN ('idle', 'answering', 'waiting_limit', 'waiting_memory', 'failed'));
  UPDATE fork_runs SET new_status = status;
  ALTER TABLE fork_runs DROP COLUMN status;
  ALTER TABLE fork_runs RENAME COLUMN new_status TO status;
  `,
  `
  -- A JSON array of credential names from the runner's config.
  ALTER TABLE forks ADD COLUMN credentials TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- A draft another fork's Claude wrote here, for the user to edit and send.
  ALTER TABLE comments ADD COLUMN drafted_by_fork_id TEXT;
  `,
  `
  -- A draft left out of the next Submit; it is selected again once that Submit is done.
  ALTER TABLE comments ADD COLUMN selected INTEGER NOT NULL DEFAULT 1;
  `,
  `
  -- A category is a name on the notes that share it, inside one group; no name, no category.
  ALTER TABLE notes ADD COLUMN category TEXT;
  `,
  `
  -- The columns of a chat's board of forks, in order: a JSON array of { id, name }. A fork with no
  -- column is in the Ungrouped section; board_position is its place among the forks that share
  -- its column, archived ones included.
  ALTER TABLE explorations ADD COLUMN board_columns TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE forks ADD COLUMN board_column_id TEXT;
  ALTER TABLE forks ADD COLUMN board_position INTEGER NOT NULL DEFAULT 0;
  UPDATE forks SET board_position = (
    SELECT count(*) FROM forks AS older
    WHERE older.exploration_id = forks.exploration_id AND older.rowid < forks.rowid
  );
  `,
  `
  -- Where the fork a draft comment starts goes on the board: null (its parent's column), 'ungrouped',
  -- 'new' (a column made when the fork is), or a column id.
  ALTER TABLE comments ADD COLUMN board_column_choice TEXT;
  `,
  `
  -- The same choice for a fork started from the reply box: kept in its draft, then in its submission.
  ALTER TABLE reply_drafts ADD COLUMN board_column_choice TEXT;
  ALTER TABLE submissions ADD COLUMN board_column_choice TEXT;
  `,
  `
  -- The model the runner answers the fork with; null follows the chat's model.
  ALTER TABLE forks ADD COLUMN model TEXT;
  `,
  `
  -- What Claude asked to do, one card each, waiting for the user's approval or decided. items is
  -- a JSON array of { id, original, final, outcome, detail, resultId }. reported_at: when the
  -- outcome went to the Claude that asked.
  CREATE TABLE action_requests (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    fork_id TEXT NOT NULL REFERENCES forks (id) ON DELETE CASCADE,
    after_message_id TEXT,
    requested_by TEXT NOT NULL CHECK (requested_by IN ('fork', 'terminal')),
    items TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'rejected')),
    decided_by TEXT CHECK (decided_by IN ('user', 'autonomous')),
    decided_at INTEGER,
    reason TEXT,
    reported_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX action_requests_by_fork ON action_requests (fork_id, status);
  CREATE INDEX action_requests_by_exploration ON action_requests (exploration_id, created_at);
  ${loggedTriggers({ table: 'action_requests', kind: 'request', key: 'id', chat: 'exploration_id' })}
  -- The main fork's Claude may request work in other forks.
  ALTER TABLE forks ADD COLUMN coordination INTEGER NOT NULL DEFAULT 0;
  -- A JSON array of the areas whose requests run without a card.
  ALTER TABLE forks ADD COLUMN autonomous TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- Claude's request to delete a note is a card now; approving it deletes the note.
  ALTER TABLE notes DROP COLUMN deletion_requested_at;
  `,
  `
  -- The ids requests promised for the forks and note groups they create, so a later request may
  -- name one before it exists. One row each, found by its id.
  CREATE TABLE request_promises (
    id TEXT PRIMARY KEY,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('fork', 'group')),
    request_id TEXT NOT NULL REFERENCES action_requests (id) ON DELETE CASCADE,
    item_id TEXT NOT NULL
  );
  CREATE INDEX request_promises_by_request ON request_promises (request_id);
  INSERT OR IGNORE INTO request_promises (id, exploration_id, kind, request_id, item_id)
    SELECT
      CASE json_extract(item.value, '$.original.kind')
        WHEN 'fork' THEN json_extract(item.value, '$.original.forkId')
        ELSE json_extract(item.value, '$.original.groupId')
      END,
      action_requests.exploration_id,
      CASE json_extract(item.value, '$.original.kind') WHEN 'fork' THEN 'fork' ELSE 'group' END,
      action_requests.id,
      json_extract(item.value, '$.id')
    FROM action_requests, json_each(action_requests.items) AS item
    WHERE json_extract(item.value, '$.original.kind') IN ('fork', 'note_group');
  `,
  `
  -- Areas of the Autonomous setting a card's Approve turned on for its fork, as a JSON array.
  ALTER TABLE action_requests ADD COLUMN allowed_areas TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- The user's edits on a waiting card, as JSON, so a reload or another device shows them.
  ALTER TABLE action_requests ADD COLUMN draft TEXT;
  `,
  `
  -- A fork's Brief: what it handles, its current goal and where it stands, written by its Claude.
  -- covers_message_id is the fork's newest message when it was written, so a reader can tell how
  -- much of the fork it describes. A fork with no Brief has no row.
  CREATE TABLE fork_briefs (
    fork_id TEXT PRIMARY KEY REFERENCES forks (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    covers_message_id TEXT
  );
  `,
  `
  -- An attempt that died mid-turn: the next one tells Claude its last turn was cut off.
  ALTER TABLE fork_runs ADD COLUMN cut_off INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A fork's run says working, the word the page shows and the terminal session's status uses.
  ALTER TABLE fork_runs ADD COLUMN new_status TEXT NOT NULL DEFAULT 'idle'
    CHECK (new_status IN ('idle', 'working', 'waiting_limit', 'waiting_memory', 'failed'));
  UPDATE fork_runs SET new_status = CASE status WHEN 'answering' THEN 'working' ELSE status END;
  ALTER TABLE fork_runs DROP COLUMN status;
  ALTER TABLE fork_runs RENAME COLUMN new_status TO status;
  `,
  `
  -- A fork's Brief reaches the page through the change log like the rest of a chat. Its table has no
  -- chat column, so the chat is the fork's; a Brief deleted with its fork logs nothing, as the
  -- fork's own deletion is logged.
  CREATE TRIGGER fork_briefs_logged_insert AFTER INSERT ON fork_briefs BEGIN
    INSERT INTO changes (exploration_id, kind, entity_id, action, created_at)
      SELECT exploration_id, 'fork_brief', NEW.fork_id, 'created', ${nowMs}
      FROM forks WHERE id = NEW.fork_id;
  END;
  CREATE TRIGGER fork_briefs_logged_update AFTER UPDATE ON fork_briefs BEGIN
    INSERT INTO changes (exploration_id, kind, entity_id, action, created_at)
      SELECT exploration_id, 'fork_brief', NEW.fork_id, 'updated', ${nowMs}
      FROM forks WHERE id = NEW.fork_id;
  END;
  CREATE TRIGGER fork_briefs_logged_delete AFTER DELETE ON fork_briefs BEGIN
    INSERT INTO changes (exploration_id, kind, entity_id, action, created_at)
      SELECT exploration_id, 'fork_brief', OLD.fork_id, 'deleted', ${nowMs}
      FROM forks WHERE id = OLD.fork_id;
  END;
  `,
  `
  -- The user's own rules for how a chat's forks write their Brief; empty when there are none.
  ALTER TABLE explorations ADD COLUMN brief_instructions TEXT NOT NULL DEFAULT '';
  `,
  `
  -- An approved card whose new fork waits for the end of the turn that asked for it, so the fork
  -- starts after that turn's answer. Its items run when the turn ends.
  ALTER TABLE action_requests ADD COLUMN deferred INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- The user's own rules for how one fork writes its Brief, on top of the chat's; empty when none.
  ALTER TABLE forks ADD COLUMN brief_instructions TEXT NOT NULL DEFAULT '';
  `,
  `
  -- When the Brief's text was written, and the message it was written with, apart from the newest
  -- confirmation (updated_at, covers_message_id), which <brief-unchanged/> moves without a new text.
  -- A Brief written before this has only its newest confirmation to go by: the reply that carried
  -- its block keeps no trace of it.
  ALTER TABLE fork_briefs ADD COLUMN written_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE fork_briefs ADD COLUMN written_message_id TEXT;
  UPDATE fork_briefs SET written_at = updated_at, written_message_id = covers_message_id;
  `,
  `
  -- A fork's factory runs: a Builder and a Reviewer taking turns on its workspace until the review
  -- leaves nothing open. A run is active until it ends Done or Stopped; a fork has at most one
  -- active run. progress holds the scans, the reports and the open findings as JSON. The lease
  -- columns say which runner drives it now, so a restart picks it up again.
  CREATE TABLE factory_runs (
    id TEXT PRIMARY KEY,
    fork_id TEXT NOT NULL REFERENCES forks (id) ON DELETE CASCADE,
    exploration_id TEXT NOT NULL REFERENCES explorations (id) ON DELETE CASCADE,
    task TEXT NOT NULL,
    state TEXT NOT NULL
      CHECK (state IN ('building', 'reviewing', 'fixing', 'done', 'stopped')),
    round INTEGER NOT NULL DEFAULT 0,
    stop_reason TEXT CHECK (stop_reason IN ('round_limit', 'failed', 'cancelled')),
    progress TEXT NOT NULL,
    stop_requested TEXT,
    lease_id TEXT,
    runner_id TEXT,
    lease_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE UNIQUE INDEX factory_runs_one_active ON factory_runs (fork_id) WHERE ended_at IS NULL;
  CREATE INDEX factory_runs_by_fork ON factory_runs (fork_id, created_at);
  -- The Builder's and the Reviewer's sessions of a fork, resumed across rounds and runs until the
  -- fork asks for fresh ones.
  CREATE TABLE factory_sessions (
    fork_id TEXT NOT NULL REFERENCES forks (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('builder', 'reviewer')),
    session_id TEXT NOT NULL,
    PRIMARY KEY (fork_id, role)
  );
  `,
  `
  -- Who sent a user-role message: the owner, the factory's end message, or the main fork, which
  -- coordinates the chat. Null on an answer. Earlier messages are told apart by the header the app
  -- wrote at the start of their text.
  ALTER TABLE messages ADD COLUMN sender TEXT
    CHECK (sender IN ('user', 'factory', 'coordinator'));
  UPDATE messages SET sender = CASE
      WHEN substr(content, 1, 21) = '**From the factory:**' THEN 'factory'
      WHEN substr(content, 1, 23) = '**From the main fork:**' THEN 'coordinator'
      ELSE 'user'
    END
  WHERE role = 'user';
  `,
  `
  -- The newest Brief the fork's agent wrote in reply to the Brief ask that was over the limit, so not
  -- kept: the page shows it folded, and the next ask says how long it was. Null once a Brief is kept.
  -- The text is cut, as the run goes to the page with every change; its length is the whole reply's.
  ALTER TABLE fork_runs ADD COLUMN too_long_brief TEXT;
  ALTER TABLE fork_runs ADD COLUMN too_long_brief_length INTEGER;
  `,
  `
  -- One record per Builder or Reviewer phase of a factory run, in the order they started: the
  -- message it was sent and the scan it was based on, how it ended and its parsed reply, and for
  -- a Builder phase the scan after it. The transcript counters cap how much of what the phase did
  -- is kept.
  CREATE TABLE factory_phases (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES factory_runs (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('builder', 'reviewer')),
    state TEXT NOT NULL CHECK (state IN ('building', 'reviewing', 'fixing')),
    round INTEGER NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    message TEXT NOT NULL,
    input_scan TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    outcome TEXT CHECK (outcome IN ('answered', 'failed', 'cancelled', 'interrupted')),
    failure TEXT,
    exit TEXT,
    host_slept INTEGER NOT NULL DEFAULT 0,
    report TEXT,
    after_scan TEXT,
    transcript_entries INTEGER NOT NULL DEFAULT 0,
    transcript_length INTEGER NOT NULL DEFAULT 0,
    transcript_truncated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX factory_phases_by_run ON factory_phases (run_id, started_at);
  -- What a phase did, as its engine reported it while it ran: text, tool calls and their results.
  CREATE TABLE factory_transcript_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phase_id TEXT NOT NULL REFERENCES factory_phases (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'tool-result')),
    tool_name TEXT,
    step_id TEXT,
    text TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX factory_transcript_by_phase ON factory_transcript_entries (phase_id, id);
  -- Runs started from now on record their phases; earlier ones keep only their progress. gates
  -- holds the post_review_gate verdicts on the run, as JSON.
  ALTER TABLE factory_runs ADD COLUMN phase_history INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE factory_runs ADD COLUMN gates TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- Phase records and transcript entries the factory backfill rebuilt from a run's session files,
  -- for runs from before phases were recorded, as against those the runner reported live.
  ALTER TABLE factory_phases ADD COLUMN backfilled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE factory_transcript_entries ADD COLUMN backfilled INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- A phase resumed once in its session after its container stopped without answering, as when
  -- the host slept, and why it stopped then. The transcript gets a marker entry where it resumed,
  -- a kind of its own, so its table is built again with the wider check and every row copied.
  ALTER TABLE factory_phases ADD COLUMN resumed_after TEXT;
  CREATE TABLE factory_transcript_entries_resumable (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phase_id TEXT NOT NULL REFERENCES factory_phases (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'tool-result', 'resumed')),
    tool_name TEXT,
    step_id TEXT,
    text TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    backfilled INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO factory_transcript_entries_resumable
    (id, phase_id, kind, tool_name, step_id, text, truncated, created_at, backfilled)
    SELECT id, phase_id, kind, tool_name, step_id, text, truncated, created_at, backfilled
    FROM factory_transcript_entries;
  DROP TABLE factory_transcript_entries;
  ALTER TABLE factory_transcript_entries_resumable RENAME TO factory_transcript_entries;
  CREATE INDEX factory_transcript_by_phase ON factory_transcript_entries (phase_id, id);
  `,
  `
  -- Where the engine session stood when a turn ended, kept on the message that ended the turn: the
  -- turn's last entry, which a later run can cut the session at, as a split does. The session id is
  -- kept too, as a fork's history can span several sessions. Messages from before have none.
  CREATE TABLE message_session_entries (
    message_id TEXT PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
  );
  -- What the fork's next run does with its session first: copy it from another fork, or cut it at
  -- an entry into a new session. Both are cleared once the engine has done it.
  ALTER TABLE fork_runs ADD COLUMN session_copy_from TEXT;
  ALTER TABLE fork_runs ADD COLUMN cut_at_entry_id TEXT;
  `,
  `
  -- An update is an answer of the agent's that no user message asked for, such as the result of a
  -- timer or a finished background task; every other message is a reply, as before.
  ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'reply'
    CHECK (kind IN ('reply', 'update'));
  `,
  `
  -- What a tool call returned, on its step, cut as a factory transcript's entries are. Steps from
  -- before have none.
  ALTER TABLE activities ADD COLUMN result TEXT;
  `,
  `
  -- What the fork's agent is told in front of its next message, such as what a split changed for
  -- it. Cleared once delivered; null while nothing waits.
  ALTER TABLE forks ADD COLUMN notices TEXT;
  `,
  `
  -- The fork whose workspace the fork's runner copies before the fork's first turn, as for the new
  -- half of a coding fork's split; cleared once the copy is done or failed. And the size of the
  -- fork's workspace as the runner last measured it after a turn, with when.
  ALTER TABLE fork_runs ADD COLUMN workspace_copy_from TEXT;
  ALTER TABLE fork_runs ADD COLUMN workspace_size_bytes INTEGER;
  ALTER TABLE fork_runs ADD COLUMN workspace_measured_at INTEGER;
  `,
];
