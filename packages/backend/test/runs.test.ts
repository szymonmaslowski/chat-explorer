import { describe, expect, it } from 'vitest';
import { leaseMs, maxFailedAttempts, RunStore } from '../src/store/runs.js';
import { shimRunnerId } from '../src/db/rows.js';
import { createTestStore, seedConversation } from './helpers.js';

function setup() {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  const runs = new RunStore(context.database, context.bus, context.store, () => context.clock.now);
  const ask = (text: string, forkId = conversation.mainForkId) => {
    context.store.submit(conversation.explorationId, forkId, text);
    context.store.deliverQueued(conversation.explorationId);
    return context.store.readFork(forkId).messages.at(-1)!;
  };
  return { ...context, ...conversation, runs, ask };
}

describe('claiming forks', () => {
  it('offers a fork with an unanswered message, and not once a turn answered it', () => {
    const { runs, ask, mainForkId, explorationId } = setup();
    expect(runs.claimable()).toEqual([]);

    const question = ask('What about Redis?');
    expect(runs.claimable()).toEqual([{ forkId: mainForkId, explorationId }]);

    const lease = runs.claim(mainForkId, 'runner-a')!;
    expect(lease).toMatchObject({ forkId: mainForkId, attempt: 1, sessionId: null });
    expect(runs.claimable()).toEqual([]);
    expect(runs.claim(mainForkId, 'runner-b')).toBeNull();

    expect(runs.pendingInput(mainForkId, lease.leaseId)).toEqual([
      { id: question.id, text: 'What about Redis?' },
    ]);
    runs.answer(mainForkId, lease.leaseId, 'Redis works.');
    runs.finishTurn(mainForkId, lease.leaseId, question.id);
    expect(runs.pendingInput(mainForkId, lease.leaseId)).toEqual([]);
    runs.release(mainForkId, lease.leaseId);
    expect(runs.claimable()).toEqual([]);
  });

  it('claims the new fork a submission starts, not the fork it was sent from', () => {
    const { runs, store, mainForkId, explorationId } = setup();
    store.submit(explorationId, mainForkId, 'Branch off here', { newFork: true });
    expect(runs.claim(mainForkId, 'runner-a')).toBeNull();
    const [, newFork] = store.forkMap(explorationId);
    expect(runs.claimable()).toEqual([{ forkId: newFork!.id, explorationId }]);
    expect(store.forkMap(explorationId)[0]?.run).toBeNull();
  });

  it('leaves a chat with a live terminal session to that session', () => {
    const { runs, ask, store, explorationId } = setup();
    ask('Still there?');
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    expect(runs.claimable()).toEqual([]);
    store.detach('shim-a');
    expect(runs.claimable()).toHaveLength(1);
  });

  it("keeps a fork's question for the runner after the terminal posted an update", () => {
    const { runs, ask, store, explorationId, mainForkId } = setup();
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    ask('Still there?');
    store.addTerminalUpdate({ shimId: 'shim-a', forkId: mainForkId, content: 'Timer done.' });

    store.detach('shim-a');

    expect(runs.claimable()).toEqual([{ forkId: mainForkId, explorationId }]);
  });

  it('offers no fork for an update after its last answer', () => {
    const { runs, store, explorationId, mainForkId } = setup();
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.addTerminalUpdate({ shimId: 'shim-a', forkId: mainForkId, content: 'Timer done.' });

    store.detach('shim-a');

    expect(runs.claimable()).toEqual([]);
  });

  it('answers archived chats, and skips deleted ones', () => {
    const { runs, ask, store, explorationId } = setup();
    store.archiveExploration(explorationId);
    ask('Anyone?');
    expect(runs.claimable()).toHaveLength(1);
    store.deleteExploration(explorationId);
    expect(runs.claimable()).toEqual([]);
  });
});

describe('leases', () => {
  it('keeps the lease of a runner that slept, unless another runner claimed the fork since', () => {
    const { runs, ask, clock, mainForkId } = setup();
    ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    clock.now += leaseMs + 1;
    runs.heartbeat(mainForkId, lease.leaseId);
    expect(runs.claim(mainForkId, 'runner-b')).toBeNull();

    clock.now += leaseMs + 1;
    const taken = runs.claim(mainForkId, 'runner-b')!;
    expect(taken.attempt).toBe(2);
    expect(() => runs.heartbeat(mainForkId, lease.leaseId)).toThrow('no longer yours');
  });

  describe('telling Claude its last turn was cut off', () => {
    it('does when the lease ran out in the middle of a turn', () => {
      const { runs, ask, clock, mainForkId } = setup();
      ask('A question');
      const lease = runs.claim(mainForkId, 'runner-a')!;
      expect(lease.cutOff).toBe(false);
      runs.startTurn(mainForkId, lease.leaseId);
      clock.now += leaseMs + 1;
      expect(runs.claim(mainForkId, 'runner-b')!.cutOff).toBe(true);
    });

    it('does not when the lease ran out between turns, after a turn that ended normally', () => {
      const { runs, ask, clock, mainForkId } = setup();
      const question = ask('A question');
      const lease = runs.claim(mainForkId, 'runner-a')!;
      runs.startTurn(mainForkId, lease.leaseId);
      // A turn that wrote no Brief, then the ask for it.
      runs.finishTurn(mainForkId, lease.leaseId, question.id);
      runs.finishTurn(mainForkId, lease.leaseId, question.id, { askedBrief: true });
      clock.now += leaseMs + 1;
      ask('Another question');
      expect(runs.claim(mainForkId, 'runner-b')!.cutOff).toBe(false);
    });

    it('still does after a runner let the fork go before starting its turn', () => {
      const { runs, ask, clock, mainForkId } = setup();
      ask('A question');
      const lease = runs.claim(mainForkId, 'runner-a')!;
      runs.startTurn(mainForkId, lease.leaseId);
      clock.now += leaseMs + 1;
      const unstarted = runs.claim(mainForkId, 'runner-b')!;
      expect(unstarted.cutOff).toBe(true);
      runs.release(mainForkId, unstarted.leaseId);
      expect(runs.claim(mainForkId, 'runner-b')!.cutOff).toBe(true);
    });

    it('does not for a fork a terminal session answered after a runner was cut off', () => {
      const { runs, ask, mainForkId } = setup();
      const question = ask('A question');
      const lease = runs.claim(mainForkId, 'runner-a')!;
      runs.startTurn(mainForkId, lease.leaseId);
      runs.fail(mainForkId, lease.leaseId, 'The runner stopped during the answer.');

      expect(runs.claim(mainForkId, shimRunnerId('shim-a'), 'shim-a')!.cutOff).toBe(true);
      runs.finishShimTurn(mainForkId, 'shim-a', question.id, 'answer-id');
      runs.releaseShimFollowUps('shim-a');

      ask('Another question');
      expect(runs.claim(mainForkId, 'runner-a')!.cutOff).toBe(false);
    });
  });

  it('marks what a dead attempt did as interrupted and stops after too many attempts', () => {
    const { runs, ask, clock, mainForkId, events } = setup();
    const question = ask('A question');
    for (let attempt = 1; attempt <= maxFailedAttempts; attempt++) {
      const lease = runs.claim(mainForkId, 'runner-a')!;
      runs.addActivity(mainForkId, lease.leaseId, {
        afterMessageId: question.id,
        kind: 'tool',
        text: `Searching, attempt ${attempt}`,
      });
      clock.now += leaseMs + 1;
    }
    expect(runs.claim(mainForkId, 'runner-a')).toBeNull();
    expect(runs.claimable()).toEqual([]);
    expect(events.filter((event) => event.type === 'activities.interrupted')).toHaveLength(
      maxFailedAttempts,
    );
    const lastRun = events.filter((event) => event.type === 'fork-run.updated').at(-1);
    expect(lastRun).toMatchObject({ run: { status: 'failed' } });

    runs.retry(mainForkId);
    expect(runs.claim(mainForkId, 'runner-a')).not.toBeNull();
  });

  it('gives the fork back after a failed run', () => {
    const { runs, ask, mainForkId } = setup();
    ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.fail(mainForkId, lease.leaseId, 'Docker is not running.');
    expect(runs.claimable()).toHaveLength(1);
    expect(() => runs.heartbeat(mainForkId, lease.leaseId)).toThrow('no longer yours');
  });

  it('does not count a message a stopped turn handled as awaiting an answer', () => {
    const { runs, store, ask, mainForkId, explorationId } = setup();
    const question = ask('Never mind');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    expect(store.forkMap(explorationId)[0]?.awaitingAnswer).toBe(true);
    runs.stopped(mainForkId, lease.leaseId, question.id);
    expect(store.forkMap(explorationId)[0]).toMatchObject({
      awaitingAnswer: false,
      run: { handledUpTo: question.id },
    });
    expect(store.listExplorations('active')[0]?.awaitingAnswer).toBe(false);
  });

  it('marks a released fork idle', () => {
    const { runs, store, ask, mainForkId, explorationId } = setup();
    ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.release(mainForkId, lease.leaseId);
    expect(store.forkMap(explorationId)[0]?.run).toMatchObject({ status: 'idle' });
  });
});

describe('what a turn reports', () => {
  it('stores the answer, the activity, the session and the usage', () => {
    const { runs, ask, store, explorationId, mainForkId } = setup();
    const question = ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.recordSession(mainForkId, lease.leaseId, 'session-1');
    runs.addActivity(mainForkId, lease.leaseId, {
      afterMessageId: question.id,
      kind: 'tool',
      text: 'Searching the web for Redis',
    });
    runs.recordUsage(mainForkId, lease.leaseId, {
      model: 'claude-haiku-5-5',
      contextTokens: 17_000,
      contextWindow: 1_000_000,
    });
    runs.answer(mainForkId, lease.leaseId, 'Use Redis.');

    const snapshot = store.snapshot(explorationId);
    expect(snapshot.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Use Redis.' });
    expect(snapshot.activities).toMatchObject([
      { afterMessageId: question.id, kind: 'tool', attempt: 1, interrupted: false },
    ]);
    expect(snapshot.forkRuns).toMatchObject([
      { status: 'working', model: 'claude-haiku-5-5', contextTokens: 17_000 },
    ]);
    runs.finishTurn(mainForkId, lease.leaseId, question.id);
    runs.release(mainForkId, lease.leaseId);
    ask('A follow-up');
    expect(runs.claim(mainForkId, 'runner-b')).toMatchObject({ sessionId: 'session-1' });
  });
});

describe("a tool step's result", () => {
  function toolStep() {
    const context = setup();
    const question = context.ask('A question');
    const lease = context.runs.claim(context.mainForkId, 'runner-a')!;
    const add = (kind: 'tool' | 'text') =>
      context.runs.addActivity(context.mainForkId, lease.leaseId, {
        afterMessageId: question.id,
        kind,
        text: 'Running pnpm test',
      });
    const record = (activityId: string, text: string) =>
      context.runs.recordActivityResult(context.mainForkId, lease.leaseId, activityId, text);
    return { ...context, add, record };
  }
  const long = `${'a'.repeat(2_000)}${'b'.repeat(1_000)}${'z'.repeat(3_072)}`;

  it.each([
    ['as it came, when short', 'Tests 12 passed', 'Tests 12 passed'],
    [
      'cut to its start and end, when long',
      long,
      `${'a'.repeat(1_024)}\n\n[… 1976 characters left out …]\n\n${'z'.repeat(3_072)}`,
    ],
    [
      'with its secrets masked',
      'git remote -v: https://x-access-token:ghs_abcdef123456@host/repo',
      'git remote -v: https://x-access-token:ghs_[redacted]@host/repo',
    ],
  ])('is kept on its step %s, and the page is told', (_, text, kept) => {
    const { add, record, store, events, explorationId } = toolStep();
    const step = add('tool');

    record(step.id, text);

    expect(store.snapshot(explorationId).activities).toMatchObject([{ id: step.id, result: kept }]);
    expect(events.at(-1)).toEqual({
      type: 'activity.updated',
      activity: expect.objectContaining({ id: step.id, result: kept }),
    });
  });

  it('is refused for a step that is no tool call, or has its result already', () => {
    const { add, record } = toolStep();
    const text = add('text');
    const tool = add('tool');
    record(tool.id, 'Tests 12 passed');

    expect(() => record(text.id, 'Tests 12 passed')).toThrow('Only a tool call has a result.');
    expect(() => record(tool.id, 'Tests 13 passed')).toThrow('The step has its result already.');
  });
});

describe('steps after an answer posted in the middle of a turn', () => {
  const step = (text: string, afterMessageId: string) => ({
    afterMessageId,
    kind: 'tool' as const,
    text,
  });

  it('go under that answer, under a fork made at it, and under the reader’s next message', () => {
    const { runs, ask, store, clock, explorationId, mainForkId } = setup();
    const question = ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.addActivity(mainForkId, lease.leaseId, step('Before', question.id));
    const first = runs.answer(mainForkId, lease.leaseId, 'Started.');
    runs.addActivity(mainForkId, lease.leaseId, step('After one', question.id));
    runs.addActivity(mainForkId, lease.leaseId, step('After two', question.id));
    clock.now += 1000;
    const fork = store.forkAtAnswer(first.id);
    runs.addActivity(mainForkId, lease.leaseId, step('After the fork', question.id));
    const second = runs.answer(mainForkId, lease.leaseId, 'Halfway.');
    runs.addActivity(mainForkId, lease.leaseId, step('After the second', question.id));
    const reply = ask('Also this');
    runs.addActivity(mainForkId, lease.leaseId, step('For the reply', reply.id));

    const placed = store
      .snapshot(explorationId)
      .activities.map((activity) => [activity.text, activity.afterMessageId]);
    expect(placed).toEqual([
      ['Before', question.id],
      ['After one', first.id],
      ['After two', first.id],
      ['After the fork', fork.id],
      ['After the second', second.id],
      ['For the reply', reply.id],
    ]);
  });
});

describe('status from the runner', () => {
  it('is listening while a runner is around, working while a fork is answered', () => {
    const { runs, ask, clock, explorationId, mainForkId } = setup();
    expect(runs.status(explorationId)).toBe('detached');
    runs.runnerSeen();
    expect(runs.status(explorationId)).toBe('listening');
    ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    expect(runs.status(explorationId)).toBe('working');
    runs.finishTurn(mainForkId, lease.leaseId, runs.pendingInput(mainForkId, lease.leaseId)[0]!.id);
    runs.release(mainForkId, lease.leaseId);
    expect(runs.status(explorationId)).toBe('listening');
    clock.now += 120_000;
    expect(runs.status(explorationId)).toBe('detached');
  });

  it('is listening while a full runner holds its leases without claiming more', () => {
    const { runs, ask, clock, explorationId, mainForkId } = setup();
    ask('A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handled = runs.pendingInput(mainForkId, lease.leaseId)[0]!.id;
    // A turn that wrote no Brief, then the ask for it.
    runs.finishTurn(mainForkId, lease.leaseId, handled);
    runs.finishTurn(mainForkId, lease.leaseId, handled, { askedBrief: true });
    for (let beat = 0; beat < 6; beat++) {
      clock.now += 20_000;
      runs.heartbeat(mainForkId, lease.leaseId);
    }
    expect(runs.status(explorationId)).toBe('listening');
    clock.now += leaseMs;
    expect(runs.status(explorationId)).toBe('detached');
  });
});

describe('archiving a fork with a run', () => {
  it('archives a fork whose runner left a waiting status behind and lost its lease', () => {
    const { runs, store, clock, mainForkId, explorationId } = setup();
    store.submit(explorationId, mainForkId, 'Branch off here', { newFork: true });
    store.deliverQueued(explorationId);
    const [, child] = store.forkMap(explorationId);
    const lease = runs.claim(child!.id, 'runner-a')!;
    runs.waitForUsageLimit(child!.id, lease.leaseId, '17:10');
    clock.now += leaseMs + 1;
    expect(store.archiveFork(child!.id).archivedAt).not.toBeNull();
    expect(runs.claimable()).toEqual([]);
  });

  it('refuses while the fork is working or waiting to, and archives it once the turn ends', () => {
    const { runs, store, mainForkId, explorationId } = setup();
    store.submit(explorationId, mainForkId, 'Branch off here', { newFork: true });
    store.deliverQueued(explorationId);
    const [, child] = store.forkMap(explorationId);
    const question = store.readFork(child!.id).messages.at(-1)!;
    const lease = runs.claim(child!.id, 'runner-a')!;
    runs.startTurn(child!.id, lease.leaseId);

    expect(() => store.archiveFork(child!.id)).toThrow(
      expect.objectContaining({
        code: 'invalid',
        message: expect.stringContaining('Wait for the answer'),
      }),
    );
    runs.waitForUsageLimit(child!.id, lease.leaseId, '17:10');
    expect(() => store.archiveFork(child!.id)).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    runs.waitForMemory(child!.id, lease.leaseId, 'No room');
    expect(() => store.archiveFork(child!.id)).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    runs.startTurn(child!.id, lease.leaseId);
    runs.answer(child!.id, lease.leaseId, 'Done.\n\n<brief>\nAn archived child.\n</brief>');
    runs.finishTurn(child!.id, lease.leaseId, question.id);
    expect(store.archiveFork(child!.id).archivedAt).not.toBeNull();
  });
});

describe('Briefs the writer writes apart from a run', () => {
  const forksOf = (writes: { forkId: string }[]) => writes.map((write) => write.forkId);

  it('drops a write whose chat was purged, and still hands out the others', () => {
    const { store, runs, mainForkId, answer } = setup();
    const purged = seedConversation(store);
    runs.queueBriefWrite(purged.mainForkId, purged.answer.id, null);
    runs.queueBriefWrite(mainForkId, answer.id, null);
    store.purgeExploration(purged.explorationId);

    expect(forksOf(runs.takeBriefWrites())).toEqual([mainForkId]);
  });

  it('hands a write out again once the runner that took it would have sent it back', () => {
    const { runs, clock, mainForkId, answer } = setup();
    runs.queueBriefWrite(mainForkId, answer.id, null);
    runs.takeBriefWrites();
    const whileWriting = forksOf(runs.takeBriefWrites());

    clock.now += 120_000;

    expect([whileWriting, forksOf(runs.takeBriefWrites())]).toEqual([[], [mainForkId]]);
  });
});
