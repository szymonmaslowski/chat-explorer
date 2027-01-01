import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('message kind migration', () => {
  it('keeps every earlier message as a reply', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE messages ADD COLUMN kind'),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at) VALUES ('fork_a', 'chat_one', 1, 1);
      INSERT INTO messages (id, exploration_id, fork_id, role, content, source, sender, created_at)
        VALUES
          ('msg_1', 'chat_one', 'fork_a', 'user', 'A question', 'live', 'user', 1),
          ('msg_2', 'chat_one', 'fork_a', 'assistant', 'An answer', 'live', NULL, 2);`);
    old.close();

    const database = new Database(path);

    expect(database.all('SELECT id, kind FROM messages ORDER BY id')).toEqual([
      { id: 'msg_1', kind: 'reply' },
      { id: 'msg_2', kind: 'reply' },
    ]);
  });
});
