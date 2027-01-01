import { describe, expect, it } from 'vitest';
import { createTestApp, seedConversation, testMachineToken } from './helpers.js';

function setup() {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  const runner = async (path: string, json: object, token = testMachineToken) => {
    const response = await context.request(`/api/runner/${path}`, {
      method: 'POST',
      json,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...context, ...conversation, runner };
}

describe('runner API', () => {
  it('refuses a runner without the machine token', async () => {
    const { runner } = setup();
    expect((await runner('claim', { runnerId: 'r' }, 'wrong')).status).toBe(401);
  });

  it("shows the page the runner's room for coding forks while the runner keeps reporting it", async () => {
    const { runner, request, clock } = setup();
    const shown = async () => (await (await request('/api/coding-capacity')).json()).capacity;
    expect(await shown()).toBeNull();
    const capacity = {
      memory: '6656m',
      availableBytes: 3 * 1024 ** 3,
      neededBytes: 2.5 * 1024 ** 3,
      forkIds: ['fork_000000000a'],
    };
    expect((await runner('capacity', { capacity })).status).toBe(200);
    expect(await shown()).toEqual(capacity);
    clock.now += 60_000;
    expect(await shown()).toEqual(capacity);
    clock.now += 60_000;
    expect(await shown()).toBeNull();
    expect((await runner('capacity', { capacity: { memory: '3g', neededBytes: -1 } })).status).toBe(
      400,
    );
  });

  it("keeps whether the runner's engine can copy and cut sessions, which splits rely on", async () => {
    const { runner, runs } = setup();
    const capabilities = {
      coding: false,
      codingOff: null,
      allowedHosts: null,
      privateHosts: [],
      credentials: [],
      limits: { memory: '6656m', cpus: null, processes: 512, workspaceLimitGb: 20 },
      sessionOperations: { available: true, reason: null },
      configHash: 'hash',
    };

    expect((await runner('capabilities', { capabilities })).status).toBe(200);

    expect(runs.lastCapabilities()?.capabilities.sessionOperations).toEqual({
      available: true,
      reason: null,
    });
  });

  it('waits for a submit, claims its fork, delivers the message and stores the answer', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    const claim = runner('claim', { runnerId: 'runner-a', waitMs: 5_000 });
    store.submit(explorationId, mainForkId, 'How long to keep them?');
    const { body } = await claim;
    expect(body.lease).toMatchObject({ forkId: mainForkId, attempt: 1 });
    const { leaseId } = body.lease;

    const input = await runner(`forks/${mainForkId}/input`, { leaseId });
    expect(input.body.messages).toEqual([
      { id: expect.any(String), text: 'How long to keep them?' },
    ]);
    expect(store.queuedSubmissions(explorationId)).toEqual([]);

    const answered = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'A minute.',
      seenUpTo: input.body.messages[0].id,
    });
    expect(answered.status).toBe(201);
    await runner(`forks/${mainForkId}/turn/finish`, {
      leaseId,
      upToMessageId: input.body.messages[0].id,
    });
    expect((await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages).toEqual([]);
    expect(store.readFork(mainForkId).messages.at(-1)).toMatchObject({ text: 'A minute.' });
  });

  it("gives a child's first session the parent's Brief instead of the parent's messages", async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Second question');
    store.deliverQueued(explorationId);
    const answer = store.addRunnerAnswer(
      mainForkId,
      'Second answer\n\n<brief>\nThe parent so far.\n</brief>',
    );
    const child = store.forkAtAnswer(answer.id);
    store.submit(explorationId, child.id, 'Child question');
    const { body } = await runner('claim', { runnerId: 'runner-a', waitMs: 1_000 });
    expect(body.lease).toMatchObject({ forkId: child.id });
    const { body: context } = await runner(`forks/${child.id}/context`, {
      leaseId: body.lease.leaseId,
      resume: false,
    });
    expect(context.history).toContain('<parent-brief>\nThe parent so far.\n</parent-brief>');
    expect(context.history).toContain('Second question');
    expect(context.history).not.toContain('Question one');
    expect(context.history).not.toContain('Child question');
  });

  it("tells a resumed engine the fork's notices once, in front of its next message", async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Second question');
    store.deliverQueued(explorationId);
    const moved = store.readFork(mainForkId).messages.at(-1)!;
    store.addRunnerAnswer(mainForkId, 'Second answer');
    const { fork } = store.splitFork(moved.id);
    store.submit(explorationId, mainForkId, 'Back here');
    const { body } = await runner('claim', { runnerId: 'runner-a', waitMs: 1_000 });
    const input = async () =>
      (await runner(`forks/${mainForkId}/input`, { leaseId: body.lease.leaseId, after: 'x' })).body;

    const first = await input();
    store.submit(explorationId, mainForkId, 'And again');
    const second = await input();

    expect([first.others?.includes(fork.id), second.others?.includes(fork.id) ?? false]).toEqual([
      true,
      false,
    ]);
  });

  describe('the Brief written for a new session', () => {
    // A child of the first answer, whose parent's Brief covers a later message, so its first
    // context asks for a Brief written as of the first answer.
    async function childNeedingBrief() {
      const context = setup();
      const { runner, store, explorationId, mainForkId, answer } = context;
      store.submit(explorationId, mainForkId, 'A later question');
      store.deliverQueued(explorationId);
      store.addRunnerAnswer(mainForkId, 'A later answer\n\n<brief>\nLater.\n</brief>');
      const child = store.forkAtAnswer(answer.id);
      store.submit(explorationId, child.id, 'Back to the first answer');
      const { body } = await runner('claim', { runnerId: 'runner-a', waitMs: 1_000 });
      const leaseId: string = body.lease.leaseId;
      const contextOf = async () =>
        (await runner(`forks/${child.id}/context`, { leaseId, resume: false })).body;
      const post = (json: object) => runner(`forks/${child.id}/written-brief`, json);
      return { ...context, child, leaseId, contextOf, post };
    }

    it('is taken from the lease holder only', async () => {
      const { leaseId, contextOf, post, answer } = await childNeedingBrief();
      expect((await contextOf()).writeBrief).toMatchObject({ pointId: answer.id });
      const refused = await post({
        leaseId: 'lease_other',
        pointId: answer.id,
        text: '<brief>\nX\n</brief>',
      });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      // Still being written: the holder's own Brief is taken.
      await post({ leaseId, pointId: answer.id, text: '<brief>\nFrom the holder.\n</brief>' });
      expect((await contextOf()).history).toContain(
        '<parent-brief>\nFrom the holder.\n</parent-brief>',
      );
    });

    it("ignores a Brief for a point that isn't the child's branch point", async () => {
      const { runner, store, explorationId, mainForkId, leaseId, contextOf, post } =
        await childNeedingBrief();
      await contextOf();
      // Another child, of the later answer, once the parent's Brief has moved on past it too.
      const later = store.readFork(mainForkId).messages.at(-1)!;
      store.submit(explorationId, mainForkId, 'A third question');
      store.deliverQueued(explorationId);
      store.addRunnerAnswer(mainForkId, 'A third answer\n\n<brief>\nThird.\n</brief>');
      const other = store.forkAtAnswer(later.id);
      store.submit(explorationId, other.id, 'Back to the later answer');
      const claimed = await runner('claim', { runnerId: 'runner-b', waitMs: 1_000 });
      const otherLease: string = claimed.body.lease.leaseId;
      const otherContext = async () =>
        (await runner(`forks/${other.id}/context`, { leaseId: otherLease, resume: false })).body;
      expect((await otherContext()).writeBrief).toMatchObject({ pointId: later.id });

      // The first child posts for the other child's point: ignored, and that write goes on.
      await post({ leaseId, pointId: later.id, text: '<brief>\nWrong child.\n</brief>' });
      await runner(`forks/${other.id}/written-brief`, {
        leaseId: otherLease,
        pointId: later.id,
        text: '<brief>\nRight child.\n</brief>',
      });
      const { history } = await otherContext();
      expect(history).toContain('Right child.');
      expect(history).not.toContain('Wrong child.');
    });

    it('stores nothing, and pauses nothing, for a point with no write in progress', async () => {
      const { leaseId, contextOf, post, answer } = await childNeedingBrief();
      const sent = await post({ leaseId, pointId: answer.id, text: '<brief>\nUnasked.\n</brief>' });
      expect(sent.status).toBe(200);
      expect((await contextOf()).writeBrief).toMatchObject({ pointId: answer.id });
    });
  });

  it('keeps the Brief of a final "[no reply]" with the answer posted earlier in the turn', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Quick and long');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const seenUpTo = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    const quick = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'The quick part.',
      seenUpTo,
    });
    expect(quick.status).toBe(201);
    const count = store.readFork(mainForkId).messages.length;

    const noReply = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: '[no reply]\n\n<brief>\nAll answered.\n</brief>',
      seenUpTo,
    });
    expect(noReply).toEqual({ status: 200, body: { posted: false } });
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'All answered.',
      coversMessageId: quick.body.id,
    });

    const final = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'Done.\n\n<brief>\nFinished.\n</brief>',
      seenUpTo,
    });
    expect(final.status).toBe(201);
    // The final reply is the turn's last part, at the end of the answer still open.
    expect(final.body).toMatchObject({ id: quick.body.id, content: 'The quick part.\n\nDone.' });
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Finished.',
      coversMessageId: final.body.id,
    });
  });

  it('keeps the Brief of a reply that posts nothing with the newest message the turn saw', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'First');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = await runner(`forks/${mainForkId}/input`, { leaseId });
    await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'Answer.\n\n<brief>\nThe earlier Brief.\n</brief>',
      seenUpTo: first.body.messages[0].id,
    });
    await runner(`forks/${mainForkId}/turn/finish`, {
      leaseId,
      upToMessageId: first.body.messages[0].id,
    });
    store.submit(explorationId, mainForkId, 'Second');
    const second = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    // Sent while the turn worked, and never handed to it.
    store.submit(explorationId, mainForkId, 'Third');
    store.deliverQueued(explorationId);
    const count = store.readFork(mainForkId).messages.length;

    const noReply = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: '[no reply]\n\n<brief>\nAfter the second.\n</brief>',
      seenUpTo: second,
    });
    expect(noReply).toEqual({ status: 200, body: { posted: false } });
    const briefOnly = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: '<brief>\nOnly the Brief.\n</brief>',
      seenUpTo: second,
    });
    expect(briefOnly).toEqual({ status: 200, body: { posted: false } });
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Only the Brief.',
      coversMessageId: second,
    });
  });

  it('says at the end of a turn whether to ask for the Brief, and keeps the fork working', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    const finish = async (upToMessageId: string, askedBrief?: boolean) =>
      (await runner(`forks/${mainForkId}/turn/finish`, { leaseId, upToMessageId, askedBrief }))
        .body;
    const status = () => store.snapshot(explorationId).forkRuns[0]?.status;
    store.submit(explorationId, mainForkId, 'First');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'No Brief here.',
      seenUpTo: first,
    });
    expect(await finish(first)).toEqual({
      briefAsk:
        "Reply with only this fork's Brief in a <brief> block, at most 3,000 characters: it has none yet.",
    });
    expect(status()).toBe('working');
    expect(await finish(first, true)).toEqual({ briefAsk: null });
    expect(status()).toBe('idle');

    store.submit(explorationId, mainForkId, 'Second');
    const second = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'With one.\n\n<brief>\nCurrent.\n</brief>',
      seenUpTo: second,
    });
    expect(await finish(second)).toEqual({ briefAsk: null });
    expect(status()).toBe('idle');

    store.submit(explorationId, mainForkId, 'Third');
    const third = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    await runner(`forks/${mainForkId}/answer`, { leaseId, content: 'Without.', seenUpTo: third });
    // The ask carries the Brief it has, which a long session may no longer hold.
    expect((await finish(third)).briefAsk).toBe(
      "Reply with only this fork's Brief in a <brief> block, at most 3,000 characters, or <brief-unchanged/> if it hasn't changed. Its current Brief:\n<current-brief>\nCurrent.\n</current-brief>",
    );
  });

  it('posts nothing of a reply to the Brief ask, with or without text besides its Brief', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'First');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = (await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages[0].id;
    const count = store.readFork(mainForkId).messages.length;

    const withText = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'Done.\n\n<brief>\nKept alone.\n</brief>',
      seenUpTo: first,
      briefOnly: true,
    });
    expect(withText).toEqual({ status: 200, body: { posted: false } });
    const noBrief = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'I forgot the Brief.',
      seenUpTo: first,
      briefOnly: true,
    });
    expect(noBrief).toEqual({ status: 200, body: { posted: false } });
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Kept alone.',
      coversMessageId: first,
    });
  });

  it('hands a message sent during a turn to the runner waiting for input', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'First');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = await runner(`forks/${mainForkId}/input`, { leaseId });
    await runner(`forks/${mainForkId}/turn/finish`, {
      leaseId,
      upToMessageId: first.body.messages[0].id,
    });

    const waiting = runner(`forks/${mainForkId}/input`, { leaseId, waitMs: 5_000 });
    store.submit(explorationId, mainForkId, 'Second, mid-turn');
    expect((await waiting).body.messages).toMatchObject([{ text: 'Second, mid-turn' }]);
  });

  it('gives the main fork back to a terminal session that attached while the runner held it', async () => {
    const { runner, store, runs, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'While the terminal was away');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = await runner(`forks/${mainForkId}/input`, { leaseId });
    const attach = () =>
      store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });

    // A turn in progress finishes in the container, with what is sent meanwhile.
    attach();
    const midTurn = runner(`forks/${mainForkId}/input`, {
      leaseId,
      waitMs: 5_000,
      after: first.body.messages[0].id,
    });
    store.submit(explorationId, mainForkId, 'Mid-turn');
    const midTurnInput = (await midTurn).body;
    expect(midTurnInput).toMatchObject({ messages: [{ text: 'Mid-turn' }], restart: false });

    // Once the turn ends, the container lets the fork go, and the next message waits for the
    // terminal.
    const waiting = runner(`forks/${mainForkId}/input`, {
      leaseId,
      waitMs: 5_000,
      after: midTurnInput.messages[0].id,
    });
    // The turn ends with the ask for the fork's Brief, which is still part of it.
    const finish = (askedBrief: boolean) =>
      runner(`forks/${mainForkId}/turn/finish`, {
        leaseId,
        upToMessageId: midTurnInput.messages[0].id,
        askedBrief,
      });
    expect((await finish(false)).body.briefAsk).not.toBeNull();
    await finish(true);
    expect((await waiting).body).toMatchObject({ messages: [], restart: true });
    store.submit(explorationId, mainForkId, 'For the terminal');
    const next = await runner(`forks/${mainForkId}/input`, { leaseId });
    expect(next.body).toMatchObject({ messages: [], restart: true });

    await runner(`forks/${mainForkId}/release`, { leaseId });
    expect(runs.claimable()).toEqual([]);
    expect(runs.claimable('shim-a')).toEqual([{ forkId: mainForkId, explorationId }]);
  });

  it('keeps a fork the terminal session never answers with the runner after it attaches', async () => {
    const { runner, store, explorationId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'For the runner');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = await runner(`forks/${side.id}/input`, { leaseId });
    await runner(`forks/${side.id}/turn/finish`, {
      leaseId,
      upToMessageId: first.body.messages[0].id,
    });
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, side.id, 'Still for the runner');
    expect((await runner(`forks/${side.id}/input`, { leaseId })).body).toMatchObject({
      messages: [{ text: 'Still for the runner' }],
      restart: false,
    });
  });

  it('takes the main fork at once from a terminal session that detaches before answering', async () => {
    const { store, hub, request } = createTestApp({ sessionLeases: true });
    const { explorationId, mainForkId } = seedConversation(store);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, mainForkId, 'Then the terminal went away');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });

    await request('/api/internal/detach', { method: 'POST', json: { shimId: 'shim-a' } });
    const claimed = await request('/api/runner/claim', {
      method: 'POST',
      json: { runnerId: 'runner-a' },
      headers: { authorization: `Bearer ${testMachineToken}` },
    });
    const { lease } = await claimed.json();
    expect(lease).toMatchObject({ forkId: mainForkId, cutOff: false });
    const input = await request(`/api/runner/forks/${mainForkId}/input`, {
      method: 'POST',
      json: { leaseId: lease.leaseId },
      headers: { authorization: `Bearer ${testMachineToken}` },
    });
    expect((await input.json()).messages).toMatchObject([{ text: 'Then the terminal went away' }]);
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({ heldByTerminal: false });
  });

  it("marks a detaching terminal session's unfinished turn as interrupted, not its finished one", async () => {
    const { store, hub, runs, request } = createTestApp({ sessionLeases: true });
    const { explorationId, mainForkId, answer } = seedConversation(store);
    const side = store.forkAtAnswer(answer.id);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, mainForkId, 'Left half done');
    store.submit(explorationId, side.id, 'Answered, then more work');
    runs.handToTerminal(side.id);
    const result = await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    const inReplyTo = (forkId: string) =>
      result.status === 'feedback'
        ? result.forks.find((fork) => fork.forkId === forkId)!.inReplyTo
        : '';
    runs.addShimActivity(mainForkId, 'shim-a', {
      afterMessageId: inReplyTo(mainForkId),
      kind: 'tool',
      text: 'Halfway',
    });
    const reply = store.addAssistantMessage({
      shimId: 'shim-a',
      forkId: side.id,
      inReplyTo: inReplyTo(side.id),
      content: 'Answered.',
    });
    runs.finishShimTurn(side.id, 'shim-a', inReplyTo(side.id), reply.id);
    runs.addShimActivity(side.id, 'shim-a', { kind: 'tool', text: 'After the answer' });

    await request('/api/internal/detach', { method: 'POST', json: { shimId: 'shim-a' } });
    const steps = Object.fromEntries(
      store.snapshot(explorationId).activities.map((step) => [step.text, step.interrupted]),
    );
    expect(steps).toEqual({ Halfway: true, 'After the answer': false });
  });

  it("keeps the result of a tool step's call with its step", async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Run the tests');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const { messages } = (await runner(`forks/${mainForkId}/input`, { leaseId })).body;
    const step = await runner(`forks/${mainForkId}/activity`, {
      leaseId,
      afterMessageId: messages[0].id,
      kind: 'tool',
      text: 'Running pnpm test',
    });

    const recorded = await runner(`forks/${mainForkId}/activity/${step.body.id}/result`, {
      leaseId,
      text: 'Tests 12 passed',
    });

    expect(recorded.status).toBe(200);
    expect(store.snapshot(explorationId).activities).toMatchObject([
      { text: 'Running pnpm test', result: 'Tests 12 passed' },
    ]);
  });

  it('rejects a stale lease', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Hello');
    await runner('claim', { runnerId: 'runner-a' });
    const stale = await runner(`forks/${mainForkId}/heartbeat`, { leaseId: 'not-mine' });
    expect(stale).toMatchObject({ status: 409, body: { error: 'stale_lease' } });
  });

  it('claims only the forks of one chat for a runner that asks so', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    const other = store.createExploration({ messages: [{ role: 'user', content: 'Other' }] });
    store.submit(explorationId, mainForkId, 'Mine');
    const { body } = await runner('claim', { runnerId: 'r', explorationId });
    expect(body.lease).toMatchObject({ forkId: mainForkId });
    const none = await runner('claim', { runnerId: 'r', explorationId });
    expect(none.body.lease).toBeNull();
    expect((await runner('claim', { runnerId: 'r' })).body.lease).toMatchObject({
      forkId: other.mainFork.id,
    });
  });
});

describe("a runner fork's missed updates", () => {
  // A runner fork that answered a first turn, on a session it resumes for the next one.
  async function answeredTurn() {
    const context = setup();
    const { runner, store, explorationId, mainForkId } = context;
    store.submit(explorationId, mainForkId, 'Watch the build');
    const { body } = await runner('claim', { runnerId: 'runner-a', waitMs: 5_000 });
    const { leaseId } = body.lease;
    await runner(`forks/${mainForkId}/context`, { leaseId, resume: false });
    const first = await runner(`forks/${mainForkId}/input`, { leaseId });
    const upToMessageId = first.body.messages[0].id;
    await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'On it.',
      seenUpTo: upToMessageId,
    });
    await runner(`forks/${mainForkId}/turn/finish`, { leaseId, upToMessageId });
    // The terminal session posts its updates into the fork, then goes.
    const postUpdates = (...contents: string[]) => {
      store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: true });
      const updates = contents.map((content) =>
        store.addTerminalUpdate({ shimId: 'shim-a', forkId: mainForkId, content }),
      );
      store.detach('shim-a');
      return updates;
    };
    const nextTurn = async (message: string) => {
      store.submit(explorationId, mainForkId, message);
      return (await runner(`forks/${mainForkId}/input`, { leaseId })).body;
    };
    return { ...context, leaseId, postUpdates, nextTurn };
  }

  it("come before the next turn's message, oldest first, and only once", async () => {
    const { postUpdates, nextTurn } = await answeredTurn();
    postUpdates('The build passed.', 'The deploy is done.');

    const next = await nextTurn('What now?');
    const after = await nextTurn('And then?');

    expect(next).toMatchObject({ messages: [{ text: 'What now?' }] });
    expect(next.others).toBe(
      'Updates posted in this fork since your last turn, by another session:\n\nThe build passed.\n\nThe deploy is done.',
    );
    expect(after.others).toBeNull();
  });

  it('come only once to a fork that hears nothing of the other forks', async () => {
    const { store, postUpdates, nextTurn, mainForkId } = await answeredTurn();
    store.setForkAwareness(mainForkId, 'separate');
    postUpdates('The build passed.');
    await nextTurn('What now?');

    const after = await nextTurn('And then?');

    expect(after.others).toBeNull();
  });

  it('cut a long update, with where to read the rest', async () => {
    const { postUpdates, nextTurn, mainForkId } = await answeredTurn();
    const [, after] = postUpdates('x'.repeat(2_500), 'Short one.');

    const { others } = await nextTurn('What now?');

    expect(others).toContain(
      `${'x'.repeat(2_000)}… read the rest with read_fork (forkId ${mainForkId}, before ${after!.id})`,
    );
    expect(others).not.toContain('x'.repeat(2_001));
  });

  it('keep to the newest 10, and say how many earlier ones were left out', async () => {
    const { postUpdates, nextTurn, mainForkId } = await answeredTurn();
    const updates = postUpdates(...Array.from({ length: 12 }, (_, index) => `Update ${index + 1}`));

    const { others } = await nextTurn('What now?');

    expect(others.split('\n\n')).toEqual([
      'Updates posted in this fork since your last turn, by another session:',
      `2 earlier updates are left out: read them with read_fork (forkId ${mainForkId}, before ${updates[2]!.id}).`,
      ...Array.from({ length: 10 }, (_, index) => `Update ${index + 3}`),
    ]);
  });

  it('are left to the history of a new session', async () => {
    const { runner, store, leaseId, postUpdates, explorationId, mainForkId } = await answeredTurn();
    await runner(`forks/${mainForkId}/release`, { leaseId });
    postUpdates('The build passed.');
    store.submit(explorationId, mainForkId, 'What now?');
    const { body } = await runner('claim', { runnerId: 'runner-a', waitMs: 5_000 });

    const context = await runner(`forks/${mainForkId}/context`, {
      leaseId: body.lease.leaseId,
      resume: false,
    });
    const input = await runner(`forks/${mainForkId}/input`, { leaseId: body.lease.leaseId });

    expect(context.body.history).toContain('The build passed.');
    expect(input.body).toMatchObject({ messages: [{ text: 'What now?' }], others: null });
  });
});

describe("a runner fork's background tasks, as the runner reports them", () => {
  async function claimed() {
    const context = setup();
    const { runner, store, explorationId, mainForkId } = context;
    store.submit(explorationId, mainForkId, 'Watch the tests');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const report = (tasks: object[]) =>
      runner(`forks/${mainForkId}/background-tasks`, { leaseId, tasks });
    return { ...context, leaseId, report };
  }

  it("go on the fork's run, oldest first, each command cut, in the event the page gets", async () => {
    const { report, events } = await claimed();

    await report([
      { id: 'b2', command: 'x'.repeat(300), startedAt: 2_000 },
      { id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 },
    ]);

    const run = events.filter((event) => event.type === 'fork-run.updated').at(-1);
    expect(run).toMatchObject({
      run: {
        backgroundTasks: [
          { id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 },
          { id: 'b2', command: 'x'.repeat(200), startedAt: 2_000 },
        ],
      },
    });
  });

  it('come with the chat the page loads, and in its catch-up', async () => {
    const { report, request, explorationId } = await claimed();
    const before = (await (await request(`/api/explorations/${explorationId}?light`)).json()).seq;

    await report([{ id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 }]);

    const light = await (await request(`/api/explorations/${explorationId}?light`)).json();
    const changes = await (
      await request(`/api/explorations/${explorationId}/changes?after=${before}`)
    ).json();
    const tasksOf = (runs: { backgroundTasks: unknown[] }[]) => runs[0]?.backgroundTasks;
    expect([tasksOf(light.forkRuns), tasksOf(changes.forkRuns)]).toEqual([
      [{ id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 }],
      [{ id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 }],
    ]);
  });

  it('come with the chat on the chats list, with the fork each runs in', async () => {
    const { report, request, mainForkId } = await claimed();

    await report([{ id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 }]);

    const [chat] = await (await request('/api/explorations')).json();
    expect(chat.backgroundTasks).toEqual([
      { id: 'b1', command: 'pnpm test --watch', startedAt: 1_000, forkId: mainForkId },
    ]);
  });

  it('go once the lease that reported them no longer holds the fork', async () => {
    const { report, runner, store, leaseId, explorationId, mainForkId } = await claimed();
    await report([{ id: 'b1', command: 'pnpm test --watch', startedAt: 1_000 }]);

    await runner(`forks/${mainForkId}/release`, { leaseId });

    expect(store.snapshot(explorationId).forkRuns[0]!.backgroundTasks).toEqual([]);
  });
});
