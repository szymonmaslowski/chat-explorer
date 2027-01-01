import { describe, expect, it } from 'vitest';
import type { RunnerCapabilities } from '@chat-explorer/shared/types.js';
import { FeedbackHub } from '../src/store/feedback-hub.js';
import { ForkSplits } from '../src/store/fork-split.js';
import { buildRunContext } from '../src/store/run-context.js';
import { answerWithRunner, createTestStore, seedConversation, testSessionId } from './helpers.js';

const capabilities = (sessionOperations: boolean): RunnerCapabilities => ({
  coding: true,
  codingOff: null,
  allowedHosts: null,
  privateHosts: [],
  credentials: [],
  limits: { memory: '6656m', cpus: null, processes: 512, workspaceLimitGb: 20 },
  sessionOperations: { available: sessionOperations, reason: null },
  configHash: 'hash',
});

// The main fork holds the seeded exchange, then two the runner answered: a split at the third
// question keeps the first two exchanges, and moves the third.
function setup(options: { sessionOperations?: boolean; closeWaitMs?: number } = {}) {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  context.runs.saveRunnerReport('capabilities', capabilities(options.sessionOperations ?? true));
  context.runs.runnerSeen();
  const splits = new ForkSplits(
    context.store,
    context.runs,
    context.bus,
    2_000,
    options.closeWaitMs ?? 2_000,
  );
  const second = answerWithRunner(context, conversation.mainForkId, 'Second');
  return { ...context, ...conversation, splits, second };
}

const until = async (condition: () => boolean, timeoutMs = 3_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

type Context = ReturnType<typeof setup>;

const noticesOf = ({ database }: Context, forkId: string) =>
  database.get<{ notices: string | null }>('SELECT notices FROM forks WHERE id = ?', forkId)!
    .notices;

const runRow = ({ database }: Context, forkId: string) =>
  database.get<{
    engine: string;
    session_id: string | null;
    session_copy_from: string | null;
    cut_at_entry_id: string | null;
    input_cursor: string | null;
    others_seen_rowid: number | null;
  }>(
    `SELECT engine, session_id, session_copy_from, cut_at_entry_id, input_cursor,
       others_seen_rowid
     FROM fork_runs WHERE fork_id = ?`,
    forkId,
  );

describe('what the new fork of a split takes from the fork', () => {
  it('takes its settings, but not coordination or the autonomous areas, which grant power', async () => {
    const context = setup();
    const { store, splits, database, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    store.setForkCoding(mainForkId, true);
    store.setForkModel(mainForkId, 'opus');
    store.setForkNetwork(mainForkId, {
      hosts: ['example.com'],
      registries: ['npm'],
      credentials: ['git-host'],
    });
    store.setForkAwareness(mainForkId, 'separate');
    store.setForkBriefInstructions(mainForkId, 'Keep it short.');
    store.setForkCoordination(mainForkId, true);
    store.setForkAutonomous(mainForkId, ['notes', 'board']);
    database.run("UPDATE fork_runs SET engine = 'other-engine' WHERE fork_id = ?", mainForkId);

    const { fork } = await splits.split(third.questionId);

    expect(fork).toMatchObject({
      coding: true,
      model: 'opus',
      network: { hosts: ['example.com'], registries: ['npm'], credentials: ['git-host'] },
      awareness: 'separate',
      briefInstructions: 'Keep it short.',
      coordination: false,
      autonomous: [],
    });
    expect(runRow(context, fork.id)).toMatchObject({ engine: 'other-engine' });
  });

  it("goes right after the fork in the fork's board column", async () => {
    const context = setup();
    const { store, splits, explorationId, answer } = context;
    const fork = store.forkAtAnswer(answer.id);
    answerWithRunner(context, fork.id, 'First here');
    const second = answerWithRunner(context, fork.id, 'Second here');
    const after = store.forkAtAnswer(answer.id);
    const columnId = store.addBoardColumn(explorationId, 'Doing').boardColumns[0]!.id;
    store.moveFork(fork.id, columnId, null);
    store.moveFork(after.id, columnId, fork.id);

    const split = await splits.split(second.questionId);

    const column = store.boardOverview(explorationId).columns[0]!;
    expect(column.forks.map((row) => row.id)).toEqual([fork.id, split.fork.id, after.id]);
  });

  it.each([
    ['covers a message the fork keeps, so both get it', 'second', true],
    ['covers a moved message, so it moves to the new fork', 'third', false],
  ])('takes the Brief that %s', async (_case, cover, kept) => {
    const context = setup();
    const { store, splits, database, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    const coversMessageId = cover === 'second' ? second.answerId : third.answerId;
    database.run(
      "UPDATE fork_briefs SET text = 'The Brief.', covers_message_id = ? WHERE fork_id = ?",
      coversMessageId,
      mainForkId,
    );
    // The writer writes the fork one it can keep only when nothing was kept.
    context.clock.now += 60 * 60_000;

    const { fork } = await splits.split(third.questionId);

    const brief = { text: 'The Brief.', coversMessageId };
    expect(store.forkBrief(fork.id)).toMatchObject(brief);
    expect(store.forkBrief(mainForkId)).toEqual(kept ? expect.objectContaining(brief) : null);
  });

  it("takes the requests asked under the moved messages, and leaves the fork's others", async () => {
    const context = setup();
    const { store, splits, database, explorationId, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    for (const [id, afterMessageId] of [
      ['request_kept', second.answerId],
      ['request_moved', third.answerId],
    ]) {
      database.run(
        `INSERT INTO action_requests (id, exploration_id, fork_id, after_message_id, requested_by,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, 'fork', 0, 0)`,
        id!,
        explorationId,
        mainForkId,
        afterMessageId!,
      );
    }

    const { fork } = await splits.split(third.questionId);

    const forkOf = (id: string) =>
      store.snapshot(explorationId).requests.find((request) => request.id === id)!.forkId;
    expect([forkOf('request_kept'), forkOf('request_moved')]).toEqual([mainForkId, fork.id]);
  });

  it("takes the fork's place in what the chat's engines hear, and the moved messages it answered", async () => {
    const context = setup();
    const { runs, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    context.database.run(
      'UPDATE fork_runs SET others_seen_rowid = 3 WHERE fork_id = ?',
      mainForkId,
    );
    // A warm fork would be claimed to be asked for its Brief.
    context.clock.now += 60 * 60_000;

    const { fork } = await splits.split(third.questionId);

    expect(runRow(context, fork.id)).toMatchObject({
      others_seen_rowid: 3,
      input_cursor: third.questionId,
    });
    expect(runs.claimable()).toEqual([]);
  });

  it('leaves the fork waiting for nothing until it gets a message, though its cursor moved', async () => {
    const context = setup();
    const { store, runs, splits, explorationId, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    context.clock.now += 60 * 60_000;
    await splits.split(third.questionId);
    expect(runs.claimable()).toEqual([]);

    store.submit(explorationId, mainForkId, 'Back here');

    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([mainForkId]);
  });
});

describe('the engine sessions of a split', () => {
  it("gives the new fork a copy of the session, and cuts the fork's own where it ends now", async () => {
    const context = setup();
    const { splits, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');

    const { fork } = await splits.split(third.questionId);

    expect(runRow(context, fork.id)).toMatchObject({
      session_id: testSessionId,
      session_copy_from: mainForkId,
    });
    expect(runRow(context, mainForkId)).toMatchObject({
      session_id: testSessionId,
      cut_at_entry_id: `entry-${second.answerId}`,
    });
  });

  it.each([
    ["the engine can't copy or cut", false, false, null],
    ['no turn of its session ended where it ends now', true, true, testSessionId],
  ])('starts the fork a new session when %s', async (_case, operations, noEntry, copied) => {
    const context = setup({ sessionOperations: operations });
    const { splits, database, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    if (noEntry) {
      database.run('DELETE FROM message_session_entries WHERE message_id = ?', second.answerId);
    }

    const { fork } = await splits.split(third.questionId);

    expect(runRow(context, mainForkId)).toMatchObject({ session_id: null, cut_at_entry_id: null });
    expect(runRow(context, fork.id)).toMatchObject({ session_id: copied });
  });
});

describe('before a split', () => {
  it('asks the fork for its Brief when its warm session owes one, so the new fork takes it', async () => {
    const context = setup();
    const { store, runs, splits, database, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third', { idle: true });
    database.run(
      'UPDATE fork_briefs SET covers_message_id = ? WHERE fork_id = ?',
      second.answerId,
      mainForkId,
    );

    const splitting = splits.split(third.questionId);
    await until(() => runs.hasBriefAsk(mainForkId));
    const ask = runs.takeBriefAsk(mainForkId, third.leaseId)!;
    runs.startTurn(mainForkId, third.leaseId);
    runs.finalAnswer(mainForkId, third.leaseId, '<brief>\nUp to date.\n</brief>', ask.seenUpTo, {
      briefOnly: true,
    });
    runs.finishTurn(mainForkId, third.leaseId, ask.seenUpTo, { askedBrief: true });
    await until(() => runs.restartRequested(third.leaseId));
    runs.release(mainForkId, third.leaseId);
    const { fork } = await splitting;

    expect(store.forkBrief(fork.id)).toMatchObject({
      text: 'Up to date.',
      coversMessageId: third.answerId,
    });
  });

  it('goes ahead with the Brief the fork has when its session is cold', async () => {
    const context = setup();
    const { store, runs, splits, database, clock, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    database.run(
      'UPDATE fork_briefs SET covers_message_id = ? WHERE fork_id = ?',
      second.answerId,
      mainForkId,
    );
    clock.now += 60 * 60_000;

    const { fork } = await splits.split(third.questionId);

    expect(runs.hasBriefAsk(mainForkId)).toBe(false);
    expect(store.forkBrief(fork.id)).toMatchObject({ coversMessageId: second.answerId });
  });

  it("closes the fork's idle engine first, so its session can be cut", async () => {
    const context = setup();
    const { runs, splits, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third', { idle: true });

    const splitting = splits.split(third.questionId);
    await until(() => runs.restartRequested(third.leaseId));
    runs.release(mainForkId, third.leaseId);
    await splitting;

    expect(runRow(context, mainForkId)).toMatchObject({
      cut_at_entry_id: `entry-${second.answerId}`,
    });
  });

  it("refuses the split, to be tried again, when the fork's engine doesn't close in time", async () => {
    const context = setup({ closeWaitMs: 20 });
    const { store, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third', { idle: true });

    await expect(splits.split(third.questionId)).rejects.toThrow(
      "This fork's engine didn't close in time. Try the split again in a moment.",
    );

    expect(store.readFork(mainForkId).messages.at(-1)!.id).toBe(third.answerId);
  });
});

describe("the fork's Brief after a split", () => {
  it('is asked of its warm engine, whose next run cuts the session with the ask', async () => {
    const context = setup();
    const { runs, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');

    await splits.split(third.questionId);

    expect(runs.hasBriefAsk(mainForkId)).toBe(true);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([mainForkId]);
    expect(runs.takeBriefWrites()).toEqual([]);
  });

  it.each([
    ['its session is cold', true, true],
    ["its session couldn't be cut", false, false],
  ])('is written by the writer as of where it ends when %s', async (_case, operations, cold) => {
    const context = setup({ sessionOperations: operations });
    const { store, runs, splits, clock, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    if (cold) clock.now += 60 * 60_000;

    await splits.split(third.questionId);
    runs.briefWritten(mainForkId, second.answerId, '<brief>\nWritten.\n</brief>');

    expect(runs.hasBriefAsk(mainForkId)).toBe(false);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Written.',
      coversMessageId: second.answerId,
    });
  });

  it('is asked for nothing when the Brief the fork keeps covers where it ends', async () => {
    const context = setup();
    const { runs, splits, database, mainForkId, second } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    database.run(
      'UPDATE fork_briefs SET covers_message_id = ? WHERE fork_id = ?',
      second.answerId,
      mainForkId,
    );
    context.clock.now += 60 * 60_000;

    await splits.split(third.questionId);

    expect(runs.hasBriefAsk(mainForkId)).toBe(false);
    expect(runs.takeBriefWrites()).toEqual([]);
  });
});

describe('the notices of a split', () => {
  it("tell the new fork its id and the fork it split from, and the fork the new fork's id", async () => {
    const context = setup();
    const { store, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');

    const { fork } = await splits.split(third.questionId);

    const forNewFork = store.takeNotices(fork.id)!;
    expect([forNewFork.includes(fork.id), forNewFork.includes(mainForkId)]).toEqual([true, true]);
    expect(store.takeNotices(mainForkId)).toContain(fork.id);
  });

  it("go once in front of the new session's conversation", async () => {
    const context = setup({ sessionOperations: false });
    const { store, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    const { fork } = await splits.split(third.questionId);
    const notices = noticesOf(context, mainForkId)!;
    const build = () =>
      buildRunContext(store, mainForkId, { resume: false, pendingIds: new Set() });

    const first = build().history!;
    const second = build().history!;

    expect([first.includes(notices), second.includes(notices)]).toEqual([true, false]);
    expect(notices).toContain(fork.id);
  });

  it('go once to the terminal session that answers the fork', async () => {
    const context = setup();
    const { store, splits, bus, clock, explorationId, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    const { fork } = await splits.split(third.questionId);
    const notices = noticesOf(context, fork.id);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    const hub = new FeedbackHub(store, bus, () => clock.now);
    const feedback = () => hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    const handedNotices = (result: Awaited<ReturnType<typeof feedback>>) =>
      result.status === 'feedback'
        ? result.forks.find((pending) => pending.forkId === fork.id)?.notices
        : undefined;

    store.submit(explorationId, fork.id, 'Go on here');
    const handed = await feedback();
    const handedAgain = await feedback();

    expect(notices).toContain(fork.id);
    expect([handedNotices(handed), handedNotices(handedAgain)]).toEqual([notices, null]);
  });
});

describe("the workspace of a coding fork's split", () => {
  // A coding fork split at its third question, with the runner about to copy its workspace.
  async function codingSplit() {
    const context = setup();
    const { store, splits, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    store.setForkCoding(mainForkId, true);
    // A warm fork would be claimed to be asked for its Brief.
    context.clock.now += 60 * 60_000;
    context.runs.runnerSeen();
    const { fork } = await splits.split(third.questionId);
    return { ...context, fork };
  }

  it('refuses while no runner is online, as the runner copies the workspace', async () => {
    const context = setup();
    const { store, splits, clock, mainForkId } = context;
    const third = answerWithRunner(context, mainForkId, 'Third');
    store.setForkCoding(mainForkId, true);
    clock.now += 60 * 60_000;

    await expect(splits.split(third.questionId)).rejects.toThrow(
      'Start the runner to split a coding fork: it copies the workspace.',
    );
  });

  it('has the runner claim the new fork to copy it, though it has nothing to answer', async () => {
    const { runs, fork, mainForkId } = await codingSplit();

    const lease = runs.claim(fork.id, 'runner-test');

    expect(lease).toMatchObject({ workspaceCopyFrom: mainForkId });
    expect(runs.workspaceCopied(fork.id, lease!.leaseId, null)).toEqual({ pending: false });
  });

  it('keeps both forks from taking a turn until the copy is done', async () => {
    const { store, runs, fork, explorationId, mainForkId } = await codingSplit();
    store.submit(explorationId, mainForkId, 'Changing files meanwhile');
    const lease = runs.claim(fork.id, 'runner-test')!;
    expect(runs.claimable()).toEqual([]);

    runs.workspaceCopied(fork.id, lease.leaseId, null);
    runs.release(fork.id, lease.leaseId);

    expect(runs.claimable().map((candidate) => candidate.forkId)).toEqual([mainForkId]);
  });

  it('tells the new fork when the copy failed, and frees the fork it was copied from', async () => {
    const { store, runs, fork, explorationId, mainForkId } = await codingSplit();
    store.submit(explorationId, mainForkId, 'Back here');
    const lease = runs.claim(fork.id, 'runner-test')!;

    runs.workspaceCopied(fork.id, lease.leaseId, 'No space left on device');

    expect(store.takeNotices(fork.id)).toContain('No space left on device');
    expect(runs.claimable().map((candidate) => candidate.forkId)).toEqual([mainForkId]);
  });
});
