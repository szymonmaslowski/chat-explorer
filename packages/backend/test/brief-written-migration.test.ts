import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('Brief written migration', () => {
  it('gives an existing Brief its newest confirmation as when it was written', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE fork_briefs ADD COLUMN written_at'),
    );
    // It comes after the fork Brief instructions migration, which reached main first.
    expect(before).toBe(
      migrations.findIndex((migration) =>
        migration.includes('ALTER TABLE forks ADD COLUMN brief_instructions'),
      ) + 1,
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, summary, created_at, updated_at)
        VALUES ('fork_a', 'chat_one', 'A', 1, 1), ('fork_b', 'chat_one', 'B', 1, 1);
      INSERT INTO fork_briefs (fork_id, text, updated_at, covers_message_id)
        VALUES ('fork_a', 'Confirmed later.', 5000, 'msg_newest'), ('fork_b', 'Old tool.', 7000, NULL);`);
    old.close();

    const database = new Database(path);
    expect(
      database.all(
        'SELECT fork_id, written_at, written_message_id FROM fork_briefs ORDER BY fork_id',
      ),
    ).toEqual([
      { fork_id: 'fork_a', written_at: 5000, written_message_id: 'msg_newest' },
      { fork_id: 'fork_b', written_at: 7000, written_message_id: null },
    ]);
  });
});
