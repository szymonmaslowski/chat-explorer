import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('activity result migration', () => {
  it('gives every earlier step no result, and keeps the messages of the schema before it', () => {
    const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-migration-'));
    const path = join(folder, 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE activities ADD COLUMN result'),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at) VALUES ('fork_a', 'chat_one', 1, 1);
      INSERT INTO messages (id, exploration_id, fork_id, role, content, source, sender, kind, created_at)
        VALUES ('msg_1', 'chat_one', 'fork_a', 'assistant', 'Done', 'live', NULL, 'update', 1);
      INSERT INTO activities (id, exploration_id, fork_id, after_message_id, attempt, kind, text, created_at)
        VALUES ('activity_1', 'chat_one', 'fork_a', 'msg_1', 1, 'tool', 'Running pnpm test', 2);`);
    old.close();

    const database = new Database(path);

    expect(database.all('SELECT id, text, result FROM activities')).toEqual([
      { id: 'activity_1', text: 'Running pnpm test', result: null },
    ]);
    expect(database.all('SELECT id, kind FROM messages')).toEqual([
      { id: 'msg_1', kind: 'update' },
    ]);
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
});
