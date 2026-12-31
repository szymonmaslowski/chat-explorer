import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';

describe('phase resume migration', () => {
  it('keeps every transcript entry as it was, and takes a resumed marker after', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE factory_phases ADD COLUMN resumed_after'),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at) VALUES ('fork_a', 'chat_one', 1, 1);
      INSERT INTO factory_runs (id, fork_id, exploration_id, task, state, round, progress, created_at, updated_at)
        VALUES ('factory_1', 'fork_a', 'chat_one', 'Add a button', 'building', 0, '{}', 1, 1);
      INSERT INTO factory_phases (id, run_id, role, state, round, model, message, input_scan, started_at)
        VALUES ('phase_1', 'factory_1', 'builder', 'building', 0, 'opus', '# Task', '{}', 1);
      INSERT INTO factory_transcript_entries
        (id, phase_id, kind, tool_name, step_id, text, truncated, created_at, backfilled)
        VALUES (7, 'phase_1', 'tool', 'Bash', 'toolu_1', 'Running pnpm test', 1, 5, 1);`);
    old.close();

    const database = new Database(path);
    database.run(
      `INSERT INTO factory_transcript_entries (phase_id, kind, text, created_at)
       VALUES ('phase_1', 'resumed', 'Resumed after: exited with code 0', 6)`,
    );

    expect(database.all('SELECT * FROM factory_transcript_entries ORDER BY id')).toEqual([
      {
        id: 7,
        phase_id: 'phase_1',
        kind: 'tool',
        tool_name: 'Bash',
        step_id: 'toolu_1',
        text: 'Running pnpm test',
        truncated: 1,
        created_at: 5,
        backfilled: 1,
      },
      {
        id: 8,
        phase_id: 'phase_1',
        kind: 'resumed',
        tool_name: null,
        step_id: null,
        text: 'Resumed after: exited with code 0',
        truncated: 0,
        created_at: 6,
        backfilled: 0,
      },
    ]);
    expect(database.get('SELECT resumed_after FROM factory_phases')).toEqual({
      resumed_after: null,
    });
  });
});
