import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('Brief instructions migration', () => {
  it('gives an existing chat no Brief instructions', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) => migration.includes('brief_instructions'));
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);`);
    old.close();

    const database = new Database(path);
    expect(database.all('SELECT id, brief_instructions FROM explorations')).toEqual([
      { id: 'chat_one', brief_instructions: '' },
    ]);
  });
});
