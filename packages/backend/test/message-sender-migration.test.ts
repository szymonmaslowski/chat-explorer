import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('message sender migration', () => {
  it("gives earlier messages their sender from the header the app wrote, and the owner's otherwise", () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE messages ADD COLUMN sender'),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at) VALUES ('fork_a', 'chat_one', 1, 1);
      INSERT INTO messages (id, exploration_id, fork_id, role, content, source, created_at)
        VALUES
          ('msg_1', 'chat_one', 'fork_a', 'user', 'A question about **From the factory:**', 'live', 1),
          ('msg_2', 'chat_one', 'fork_a', 'assistant', '**From the factory:** quoted', 'live', 2),
          ('msg_3', 'chat_one', 'fork_a', 'user', '**From the factory:**\n\nDone.', 'live', 3),
          ('msg_4', 'chat_one', 'fork_a', 'user', '**From the main fork:**\n\nLook again.', 'live', 4);`);
    old.close();

    const database = new Database(path);

    expect(database.all('SELECT id, sender FROM messages ORDER BY id')).toEqual([
      { id: 'msg_1', sender: 'user' },
      { id: 'msg_2', sender: null },
      { id: 'msg_3', sender: 'factory' },
      { id: 'msg_4', sender: 'coordinator' },
    ]);
  });
});
