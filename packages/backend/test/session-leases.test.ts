import { describe, expect, it } from 'vitest';
import { FeedbackHub } from '../src/store/feedback-hub.js';
import { followUpIdleMs, leaseMs, RunStore } from '../src/store/runs.js';
import { supervisorMessagePrefix } from '../src/store/store.js';
import { createTestStore, seedConversation } from './helpers.js';

function setup() {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  const hub = new FeedbackHub(context.store, context.bus, () => context.clock.now, context.runs);
  context.store.attach({
    explorationId: conversation.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  const feedback = () =>
    hub.waitForFeedback({
      explorationId: conversation.explorationId,
      shimId: 'shim-a',
      waitMs: 10,
    });
  return { ...context, ...conversation, hub, feedback };
}

const forkIds = (result: Awaited<ReturnType<ReturnType<typeof setup>['feedback']>>) =>
  result.status === 'feedback' ? result.forks.map((fork) => fork.forkId) : [];

describe('an attached terminal session as the runner of its chat', () => {
  it('holds the forks it was handed until it answers them', async () => {
    const { store, runs, feedback, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'For the session');
    const result = await feedback();
    expect(result).toMatchObject({ status: 'feedback', forks: [{ forkId: mainForkId }] });
    expect(runs.claimable()).toEqual([]);
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      status: 'working',
      heldByTerminal: true,
    });
    expect(runs.requestStop(mainForkId)).toBe(false);

    const handedAgain = await feedback();
    expect(handedAgain).toMatchObject({ forks: [{ forkId: mainForkId }] });

    const fork = result.status === 'feedback' ? result.forks[0]! : null;
    store.addAssistantMessage({
      shimId: 'shim-a',
      forkId: mainForkId,
      inReplyTo: fork!.inReplyTo,
      content: 'Answered.',
    });
    runs.finishShimTurn(mainForkId, 'shim-a', fork!.inReplyTo, 'answer-id');
    // It keeps the fork while it works on after answering.
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      status: 'working',
      heldByTerminal: true,
    });
    runs.releaseShimFollowUps('shim-a');
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      status: 'idle',
      heldByTerminal: false,
    });
    expect(await feedback()).toEqual({ status: 'timeout' });
  });

  it('lets go of a fork it answered when it stops making steps or goes away', async () => {
    const { store, runs, clock, feedback, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Long work');
    const result = await feedback();
    const inReplyTo = result.status === 'feedback' ? result.forks[0]!.inReplyTo : '';
    runs.finishShimTurn(mainForkId, 'shim-a', inReplyTo, 'answer-id');

    clock.now += followUpIdleMs - 1;
    runs.renewShimLeases('shim-a');
    runs.releaseStaleFollowUps();
    expect(runs.shimFollowUps(explorationId, 'shim-a')).toEqual([mainForkId]);
    clock.now += 2;
    runs.releaseStaleFollowUps();
    expect(runs.shimFollowUps(explorationId, 'shim-a')).toEqual([]);
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({ status: 'idle' });

    store.submit(explorationId, mainForkId, 'More');
    const again = await feedback();
    runs.finishShimTurn(
      mainForkId,
      'shim-a',
      again.status === 'feedback' ? again.forks[0]!.inReplyTo : '',
      'answer-2',
    );
    clock.now += leaseMs + 1;
    runs.releaseStaleFollowUps();
    expect(runs.shimFollowUps(explorationId, 'shim-a')).toEqual([]);
    expect(runs.claimable()).toEqual([]);
  });

  it('lets go of an answered fork whose follow-up a daemon restart forgot', async () => {
    const context = setup();
    const { store, feedback, explorationId, mainForkId, database, bus, clock } = context;
    store.submit(explorationId, mainForkId, 'Before the restart');
    const result = await feedback();
    const inReplyTo = result.status === 'feedback' ? result.forks[0]!.inReplyTo : '';
    context.runs.finishShimTurn(mainForkId, 'shim-a', inReplyTo, 'answer-id');

    const restarted = new RunStore(database, bus, store, () => clock.now);
    restarted.releaseStaleFollowUps();
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      status: 'idle',
      heldByTerminal: false,
    });
  });

  it('keeps its leases while it heartbeats, and leaves them to a runner once it is gone', async () => {
    const { store, runs, clock, feedback, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Then it went away');
    await feedback();
    clock.now += leaseMs - 1;
    runs.renewShimLeases('shim-a');
    clock.now += leaseMs - 1;
    expect(runs.claimable('shim-a')).toEqual([]);

    store.detach('shim-a');
    clock.now += leaseMs + 1;
    expect(runs.claimable()).toEqual([{ forkId: mainForkId, explorationId }]);
  });

  it('answers only the main fork while a runner is online, and leaves the others to it', async () => {
    const { store, runs, feedback, explorationId, mainForkId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'For the runner');
    store.submit(explorationId, mainForkId, 'For the session');
    runs.runnerSeen();

    expect(forkIds(await feedback())).toEqual([mainForkId]);
    expect(runs.claimable()).toEqual([{ forkId: side.id, explorationId }]);
  });

  it('counts a full runner that holds leases and stopped claiming as online', async () => {
    const { store, runs, hub, clock, feedback, explorationId, answer } = setup();
    const busy = store.forkAtAnswer(answer.id);
    const waiting = store.forkAtAnswer(answer.id);
    store.submit(explorationId, busy.id, 'Keeps the runner busy');
    store.deliverQueued(explorationId);
    runs.runnerSeen();
    const lease = runs.claim(busy.id, 'runner-a')!;
    store.submit(explorationId, waiting.id, 'Waits for a free slot');
    for (let beat = 0; beat < 6; beat++) {
      clock.now += 20_000;
      runs.heartbeat(busy.id, lease.leaseId);
    }

    expect(hub.runnerOffline()).toBe(false);
    expect(forkIds(await feedback())).toEqual([]);
    expect(runs.claimable().map((fork) => fork.forkId)).toContain(waiting.id);

    clock.now += leaseMs;
    expect(hub.runnerOffline()).toBe(true);
  });

  it('takes every fork of its chat when no runner is set up', async () => {
    const { store, bus, clock, explorationId, mainForkId, answer } = setup();
    const withoutRunner = new FeedbackHub(store, bus, () => clock.now);
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Nobody else is here');
    store.submit(explorationId, mainForkId, 'Main too');

    const result = await withoutRunner.waitForFeedback({
      explorationId,
      shimId: 'shim-a',
      waitMs: 10,
    });
    expect(forkIds(result).toSorted()).toEqual([mainForkId, side.id].toSorted());
    expect(withoutRunner.runnerOffline()).toBe(false);
  });

  it('leaves the other forks waiting while the runner is offline, until one is handed to it', async () => {
    const { store, runs, hub, feedback, explorationId, mainForkId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'The runner is gone');
    store.submit(explorationId, mainForkId, 'Main as always');

    expect(hub.runnerOffline()).toBe(true);
    const first = await feedback();
    expect(forkIds(first)).toEqual([mainForkId]);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([side.id]);

    hub.handToTerminal(side.id);
    expect(runs.claimable()).toEqual([]);
    const second = await feedback();
    expect(forkIds(second).toSorted()).toEqual([mainForkId, side.id].toSorted());
    expect(
      store.snapshot(explorationId).forkRuns.find((run) => run.forkId === side.id),
    ).toMatchObject({ heldByTerminal: true });
  });

  it('gives a handed fork back to the runner once the session answered it', async () => {
    const { store, runs, hub, feedback, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Answer this one here');
    hub.handToTerminal(side.id);
    const result = await feedback();
    const inReplyTo = result.status === 'feedback' ? result.forks[0]!.inReplyTo : '';
    runs.finishShimTurn(side.id, 'shim-a', inReplyTo, 'answer-id');
    runs.releaseShimFollowUps('shim-a');

    store.submit(explorationId, side.id, 'The next one waits for the runner');
    expect(forkIds(await feedback())).toEqual([]);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([side.id]);
  });

  it('refuses to hand over the main fork, a coding fork, or a fork with no session attached', () => {
    const { store, hub, mainForkId, answer } = setup();
    const coding = store.forkAtAnswer(answer.id);
    store.setForkCoding(coding.id, true);
    expect(() => hub.handToTerminal(mainForkId)).toThrow(/main fork/);
    expect(() => hub.handToTerminal(coding.id)).toThrow(/coding fork/);

    const plain = store.forkAtAnswer(answer.id);
    store.detach('shim-a');
    expect(() => hub.handToTerminal(plain.id)).toThrow(/No terminal session/);
  });

  it('refuses a hand-over while the runner is online, or of a fork with nothing to answer', () => {
    const { store, runs, hub, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    expect(() => hub.handToTerminal(side.id)).toThrow(/nothing to answer/);

    store.submit(explorationId, side.id, 'For the runner');
    runs.runnerSeen();
    expect(() => hub.handToTerminal(side.id)).toThrow(/runner is online/);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([side.id]);
  });

  it('uses a hand-over up when the runner takes the fork first', async () => {
    const { store, runs, explorationId, answer, feedback } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Handed, then the session went away');
    runs.handToTerminal(side.id);
    store.detach('shim-a');
    runs.runnerSeen();
    const lease = runs.claim(side.id, 'runner-a')!;
    const handled = runs.pendingInput(side.id, lease.leaseId).at(-1)!.id;
    runs.finishTurn(side.id, lease.leaseId, handled);
    runs.release(side.id, lease.leaseId);

    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, side.id, "This one is the runner's again");
    expect(forkIds(await feedback())).toEqual([]);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([side.id]);
  });

  it('says no terminal is attached after the runner died mid-turn with no session', () => {
    const { store, runs, hub, clock, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'The runner dies on this one');
    store.detach('shim-a');
    runs.runnerSeen();
    runs.claim(side.id, 'runner-a');
    clock.now += 10 * 60_000;

    expect(hub.status(explorationId)).toBe('working');
    expect(hub.runnerOffline()).toBe(true);
    expect(hub.terminalAttached(explorationId)).toBe(false);
  });

  it('hands over the fork a runner died on in the middle of its turn', async () => {
    const { store, runs, hub, clock, feedback, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'The runner dies on this one');
    store.deliverQueued(explorationId);
    runs.runnerSeen();
    runs.claim(side.id, 'runner-a');
    clock.now += 2 * 60_000;
    await feedback();

    hub.handToTerminal(side.id);
    expect(forkIds(await feedback())).toContain(side.id);
  });

  it('keeps a hand-over for the session it was made to, not one that attaches later', async () => {
    const { store, runs, hub, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Handed to the first session');
    hub.handToTerminal(side.id);
    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: true });

    const later = await hub.waitForFeedback({ explorationId, shimId: 'shim-b', waitMs: 10 });
    expect(forkIds(later)).not.toContain(side.id);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([side.id]);
  });
});

describe('the main fork overseeing the other forks', () => {
  it('sends a fork a message the runner picks up, marked as coming from the main fork', () => {
    const { store, runs, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    runs.runnerSeen();
    store.addSupervisorMessage(side.id, 'Look at the second option too.');

    expect(store.readFork(side.id).messages.at(-1)).toMatchObject({
      role: 'user',
      text: `${supervisorMessagePrefix}\n\nLook at the second option too.`,
    });
    expect(runs.claimable()).toEqual([{ forkId: side.id, explorationId }]);
  });

  it('refuses to message the main fork', () => {
    const { store, mainForkId } = setup();
    expect(() => store.addSupervisorMessage(mainForkId, 'Hi')).toThrow(/main fork/);
  });

  it("shows each fork's run on the map", async () => {
    const { store, feedback, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Working on it');
    await feedback();
    expect(store.forkMap(explorationId)[0]?.run).toMatchObject({
      status: 'working',
      heldByTerminal: true,
    });
  });
});
