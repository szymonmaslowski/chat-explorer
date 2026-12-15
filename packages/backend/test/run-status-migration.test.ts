import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('run status migration', () => {
  it('renames a working run from answering to working and keeps the other statuses', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes("WHEN 'answering' THEN 'working'"),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at)
        VALUES ('fork_a', 'chat_one', 1, 1), ('fork_b', 'chat_one', 1, 1),
          ('fork_c', 'chat_one', 1, 1);
      INSERT INTO fork_runs (fork_id, exploration_id, status, updated_at)
        VALUES ('fork_a', 'chat_one', 'answering', 1), ('fork_b', 'chat_one', 'waiting_memory', 1),
          ('fork_c', 'chat_one', 'idle', 1);`);
    old.close();

    const database = new Database(path);
    expect(database.all('SELECT fork_id, status FROM fork_runs ORDER BY fork_id')).toEqual([
      { fork_id: 'fork_a', status: 'working' },
      { fork_id: 'fork_b', status: 'waiting_memory' },
      { fork_id: 'fork_c', status: 'idle' },
    ]);
    expect(() =>
      database.run("UPDATE fork_runs SET status = 'answering' WHERE fork_id = 'fork_a'"),
    ).toThrow(/CHECK/);
  });
});
