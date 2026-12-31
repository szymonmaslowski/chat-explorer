import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '@chat-explorer/backend/db/database.js';
import { EventBus } from '@chat-explorer/backend/store/event-bus.js';
import { ChatStore } from '@chat-explorer/backend/store/store.js';
import { runnerEnginePaths } from '@chat-explorer/runner/engine-paths.js';
import { jsonRetryPrompt } from '@chat-explorer/runner/factory/phase-output.js';
import { transcriptEntryHeadLength } from '@chat-explorer/shared/factory.js';
import { backfillFactoryRuns, BackfillRefusedError } from '../src/factory-backfill.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const second = 1_000;
const at = (seconds: number) => 1_700_000_000_000 + seconds * second;

const builderReply = (summary: string) =>
  JSON.stringify({ summary, checks: 'unit: 3 passed', answers: [] });
const reviewerReply = (verdict: 'approved' | 'changes_requested') =>
  JSON.stringify({
    verdict,
    summary: verdict === 'approved' ? 'Ready' : 'One nit',
    previous: [],
    findings:
      verdict === 'approved'
        ? []
        : [
            {
              id: 'f1',
              path: 'app/a.ts',
              startLine: 1,
              line: 2,
              severity: 'nit',
              body: 'Name it saveButton',
              suggestion: '',
            },
          ],
  });

// Lines of a Claude Code session file, with fields the backfill doesn't read, as real ones have.
let lineNumber = 0;
const line = (type: 'user' | 'assistant', seconds: number, content: unknown) =>
  JSON.stringify({
    type,
    uuid: `uuid-${(lineNumber += 1)}`,
    parentUuid: null,
    sessionId: 'session-1',
    cwd: '/workspace',
    version: '2.1.0',
    timestamp: new Date(at(seconds)).toISOString(),
    message: { role: type, content, ...(type === 'assistant' && { model: 'claude-opus' }) },
  });
const said = (seconds: number, text: string) =>
  line('assistant', seconds, [{ type: 'text', text }]);
const runner = (seconds: number, text: string) => line('user', seconds, text);

const longOutput = `${'a'.repeat(2_000)}${'z'.repeat(4_000)}`;

// Run A (100 to 200 s): build, a review with a finding, a fix, an approving review, Done. Run B
// (300 to 350 s): a Builder that answered prose twice, so the run stopped failed. One Builder and
// one Reviewer session span both, as a fork's sessions are resumed across its runs.
const builderSession = [
  runner(110, '# Task\n\nAdd a save button\n\nThe workspace is /workspace.'),
  line('assistant', 111, [
    { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pnpm test' } },
  ]),
  line('user', 112, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: longOutput }]),
  said(113, builderReply('Built the button')),
  runner(150, "# Review round 1 of 5: changes requested\n\nThe Reviewer's summary: One nit"),
  said(151, builderReply('Renamed it')),
  runner(310, '# Task\n\nAdd a cancel button\n\nThe workspace is /workspace.'),
  said(311, 'Done!'),
  runner(320, jsonRetryPrompt),
  said(321, 'Still prose'),
  runner(710, '# Task\n\nAdd a reset button\n\nThe workspace is /workspace.'),
];
const reviewerSession = [
  runner(120, '# Review, round 1 of 5\n\nThe workspace is /workspace, read-only.'),
  said(121, reviewerReply('changes_requested')),
  runner(160, '# Review, round 2 of 5\n\nThe workspace is /workspace, read-only.'),
  said(161, reviewerReply('approved')),
];

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'backfill-'));
  folders.push(home);
  const databasePath = join(home, 'chat-explorer.db');
  const runnerPath = join(home, 'runner');
  const database = new Database(databasePath);
  const store = new ChatStore(database, new EventBus(), () => at(0));
  const { exploration, mainFork } = store.createExploration({ title: 'Test', messages: [] });
  const otherFork = store.createExploration({ title: 'Other', messages: [] });
  const insertRun = (
    id: string,
    forkId: string,
    explorationId: string,
    run: {
      from: number;
      to: number | null;
      state: string;
      stopReason?: string;
      stopDetail?: string;
    },
  ) =>
    database.run(
      `INSERT INTO factory_runs (id, fork_id, exploration_id, task, state, round, stop_reason,
         progress, created_at, updated_at, ended_at)
       VALUES (?, ?, ?, 'Add a button', ?, 2, ?, ?, ?, ?, ?)`,
      id,
      forkId,
      explorationId,
      run.state,
      run.stopReason ?? null,
      JSON.stringify({ stopDetail: run.stopDetail ?? null }),
      at(run.from),
      at(run.to ?? run.from),
      run.to === null ? null : at(run.to),
    );
  insertRun('factory_a', mainFork.id, exploration.id, { from: 100, to: 200, state: 'done' });
  insertRun('factory_b', mainFork.id, exploration.id, {
    from: 300,
    to: 350,
    state: 'stopped',
    stopReason: 'failed',
    stopDetail: "The Builder's reply wasn't the JSON asked for, twice.",
  });
  insertRun('factory_c', otherFork.mainFork.id, otherFork.exploration.id, {
    from: 100,
    to: 200,
    state: 'done',
  });
  insertRun('factory_d', mainFork.id, exploration.id, { from: 500, to: 600, state: 'done' });
  insertRun('factory_e', mainFork.id, exploration.id, { from: 700, to: null, state: 'building' });
  database.close();
  const factory = join(runnerPath, 'forks', mainFork.id, 'factory');
  for (const [folder, lines] of [
    ['builder-projects', builderSession],
    ['reviewer-projects', reviewerSession],
  ] as const) {
    mkdirSync(join(factory, folder, '-workspace'), { recursive: true });
    writeFileSync(join(factory, folder, '-workspace', 'session-1.jsonl'), `${lines.join('\n')}\n`);
  }
  const backfill = (apply: boolean) =>
    backfillFactoryRuns({
      databasePath,
      home,
      enginePaths: runnerEnginePaths({
        runnerPath,
        filesPath: join(home, 'files'),
        workspacesPath: join(home, 'workspaces'),
      }),
      apply,
      now: () => at(1_000),
    });
  const read = <Row>(sql: string) => {
    const reader = new Database(databasePath);
    try {
      return reader.all<Row>(sql);
    } finally {
      reader.close();
    }
  };
  return { home, databasePath, backfill, read, forkId: mainFork.id };
}

const planOf = (report: ReturnType<ReturnType<typeof setup>['backfill']>, runId: string) =>
  report.planned.find((plan) => plan.run.id === runId)!.phases;

describe('the factory backfill', () => {
  it('cuts one session that spans two runs by their times', () => {
    const { backfill } = setup();

    const report = backfill(false);

    expect(planOf(report, 'factory_a').map((phase) => phase.startedAt)).toEqual(
      [110, 120, 150, 160].map(at),
    );
    expect(planOf(report, 'factory_b').map((phase) => phase.startedAt)).toEqual([at(310)]);
  });

  it('tells Building, Fixing and Reviewing apart and counts the rounds', () => {
    const { backfill } = setup();

    const phases = planOf(backfill(false), 'factory_a');

    expect(phases.map((phase) => [phase.role, phase.state, phase.round])).toEqual([
      ['builder', 'building', 0],
      ['reviewer', 'reviewing', 1],
      ['builder', 'fixing', 1],
      ['reviewer', 'reviewing', 2],
    ]);
  });

  it("parses each phase's reply, and gives one with none the run's stop detail", () => {
    const { backfill } = setup();

    const report = backfill(false);

    expect(planOf(report, 'factory_a')).toMatchObject([
      { outcome: 'answered', endedAt: at(113), report: { summary: 'Built the button' } },
      { outcome: 'answered', report: { verdict: 'changes_requested', findings: [{ id: 'f1' }] } },
      { outcome: 'answered', report: { summary: 'Renamed it' } },
      { outcome: 'answered', report: { verdict: 'approved' } },
    ]);
    expect(planOf(report, 'factory_b')).toMatchObject([
      {
        message: '# Task\n\nAdd a cancel button\n\nThe workspace is /workspace.',
        outcome: 'failed',
        failure: "The Builder's reply wasn't the JSON asked for, twice.",
        report: null,
        endedAt: at(321),
      },
    ]);
  });

  it('lists the runs it cannot match, with why', () => {
    const { backfill } = setup();

    const { unmatched } = backfill(false);

    expect(unmatched.map(({ run, reason }) => [run.id, reason])).toEqual([
      ['factory_c', 'its fork has no factory session files'],
      [
        'factory_d',
        `no runner message in its fork's session files between ${new Date(at(500)).toISOString()} and ${new Date(at(600)).toISOString()}`,
      ],
      ['factory_e', 'still active: run the backfill again once it has ended'],
    ]);
  });

  it('leaves a run that is still active for later, listing it with why', () => {
    const { backfill, read } = setup();

    const report = backfill(true);

    expect(report.unmatched).toContainEqual({
      run: expect.objectContaining({ id: 'factory_e' }),
      reason: 'still active: run the backfill again once it has ended',
    });
    expect(read("SELECT COUNT(*) AS count FROM factory_phases WHERE run_id = 'factory_e'")).toEqual(
      [{ count: 0 }],
    );
  });

  it('writes nothing on a dry run', () => {
    const { backfill, read, home } = setup();

    backfill(false);

    expect(read<{ count: number }>('SELECT COUNT(*) AS count FROM factory_phases')).toEqual([
      { count: 0 },
    ]);
    expect(existsSync(join(home, 'backups'))).toBe(false);
  });

  it('writes the phases and their transcripts marked as backfilled, keeping the run as stored', () => {
    const { backfill, read } = setup();

    const report = backfill(true);

    expect(report.written).toEqual(['factory_a', 'factory_b']);
    expect(
      read('SELECT id, state, stop_reason, phase_history FROM factory_runs ORDER BY id'),
    ).toEqual([
      { id: 'factory_a', state: 'done', stop_reason: null, phase_history: 1 },
      { id: 'factory_b', state: 'stopped', stop_reason: 'failed', phase_history: 1 },
      { id: 'factory_c', state: 'done', stop_reason: null, phase_history: 0 },
      { id: 'factory_d', state: 'done', stop_reason: null, phase_history: 0 },
      { id: 'factory_e', state: 'building', stop_reason: null, phase_history: 0 },
    ]);
    expect(read<{ backfilled: number }>('SELECT DISTINCT backfilled FROM factory_phases')).toEqual([
      { backfilled: 1 },
    ]);
  });

  it('rebuilds a transcript with step summaries and results cut to their start and end', () => {
    const { backfill, read } = setup();

    backfill(true);

    const entries = read<{
      kind: string;
      tool_name: string | null;
      step_id: string | null;
      text: string;
      truncated: number;
      backfilled: number;
    }>(
      `SELECT kind, tool_name, step_id, text, truncated, backfilled FROM factory_transcript_entries
       WHERE phase_id = (SELECT id FROM factory_phases WHERE run_id = 'factory_a'
         ORDER BY started_at LIMIT 1)
       ORDER BY id`,
    );
    expect(entries.map(({ text: _text, ...entry }) => entry)).toEqual([
      { kind: 'tool', tool_name: 'Bash', step_id: 'toolu_1', truncated: 0, backfilled: 1 },
      { kind: 'tool-result', tool_name: null, step_id: 'toolu_1', truncated: 1, backfilled: 1 },
      { kind: 'text', tool_name: null, step_id: null, truncated: 0, backfilled: 1 },
    ]);
    expect(entries[0]!.text).toBe('Running pnpm test');
    expect(entries[1]!.text.startsWith('a'.repeat(transcriptEntryHeadLength))).toBe(true);
    expect(entries[1]!.text).toContain('characters left out');
    expect(entries[1]!.text.endsWith('z'.repeat(3_072))).toBe(true);
  });

  it('copies the database into backups before it writes', () => {
    const { backfill, home } = setup();

    const report = backfill(true);

    expect(readdirSync(join(home, 'backups'))).toEqual([
      'chat-explorer-2023-11-14T22-30-00-000Z-before-factory-backfill.db',
    ]);
    const backup = new Database(report.backupPath!);
    const phases = backup.all<{ count: number }>('SELECT COUNT(*) AS count FROM factory_phases');
    backup.close();
    expect(phases).toEqual([{ count: 0 }]);
  });

  it('writes nothing, and makes no backup, the second time it applies', () => {
    const { backfill, read, home } = setup();
    backfill(true);
    const before = read('SELECT id FROM factory_phases ORDER BY id');

    const again = backfill(true);

    expect(again).toMatchObject({ planned: [], written: [], backupPath: null });
    expect(read('SELECT id FROM factory_phases ORDER BY id')).toEqual(before);
    expect(readdirSync(join(home, 'backups'))).toHaveLength(1);
  });

  it('refuses a database behind its schema, rather than migrate one a daemon may hold', () => {
    const { backfill, databasePath } = setup();
    const database = new Database(databasePath);
    database.run('PRAGMA user_version = 1');
    database.close();

    expect(() => backfill(false)).toThrow(BackfillRefusedError);
  });
});
