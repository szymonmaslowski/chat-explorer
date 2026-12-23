import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('deferred requests migration', () => {
  it('leaves every existing card not deferred, waiting or decided', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) => migration.includes('ADD COLUMN deferred'));
    // It comes after every migration that was on main when it was written.
    expect(before).toBe(
      migrations.findIndex((migration) =>
        migration.includes('ALTER TABLE explorations ADD COLUMN brief_instructions'),
      ) + 1,
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, summary, created_at, updated_at)
        VALUES ('fork_main', 'chat_one', 'Main', 1, 1);
      INSERT INTO action_requests (id, exploration_id, fork_id, requested_by, items, status,
          created_at, updated_at)
        VALUES ('req_waiting', 'chat_one', 'fork_main', 'fork', '[]', 'waiting', 1, 1),
          ('req_decided', 'chat_one', 'fork_main', 'fork', '[]', 'approved', 1, 1);`);
    old.close();

    const database = new Database(path);
    expect(database.all('SELECT id, status, deferred FROM action_requests ORDER BY id')).toEqual([
      { id: 'req_decided', status: 'approved', deferred: 0 },
      { id: 'req_waiting', status: 'waiting', deferred: 0 },
    ]);
    expect(database.get('PRAGMA user_version')).toEqual({ user_version: migrations.length });
  });
});
