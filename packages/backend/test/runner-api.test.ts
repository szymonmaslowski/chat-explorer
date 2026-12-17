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

    const answered = await runner(`forks/${mainForkId}/answer`, { leaseId, content: 'A minute.' });
    expect(answered.status).toBe(201);
    await runner(`forks/${mainForkId}/turn/finish`, {
      leaseId,
      upToMessageId: input.body.messages[0].id,
    });
    expect((await runner(`forks/${mainForkId}/input`, { leaseId })).body.messages).toEqual([]);
    expect(store.readFork(mainForkId).messages.at(-1)).toMatchObject({ text: 'A minute.' });
  });

  it('keeps the Brief of a final "[no reply]" with the answer posted earlier in the turn', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Quick and long');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    await runner(`forks/${mainForkId}/input`, { leaseId });
    const quick = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'The quick part.',
    });
    expect(quick.status).toBe(201);
    const count = store.readFork(mainForkId).messages.length;

    const noReply = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: '[no reply]\n\n<brief>\nAll answered.\n</brief>',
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
    });
    expect(final.status).toBe(201);
    expect(final.body.content).toBe('Done.');
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Finished.',
      coversMessageId: final.body.id,
    });
  });

  it('drops the Brief of a final "[no reply]" when the turn posted no answer', async () => {
    const { runner, store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'First');
    const { leaseId } = (await runner('claim', { runnerId: 'runner-a' })).body.lease;
    const first = await runner(`forks/${mainForkId}/input`, { leaseId });
    const earlier = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: 'Answer.\n\n<brief>\nThe earlier Brief.\n</brief>',
    });
    await runner(`forks/${mainForkId}/turn/finish`, {
      leaseId,
      upToMessageId: first.body.messages[0].id,
    });
    store.submit(explorationId, mainForkId, 'Second');
    await runner(`forks/${mainForkId}/input`, { leaseId });
    const count = store.readFork(mainForkId).messages.length;

    const noReply = await runner(`forks/${mainForkId}/answer`, {
      leaseId,
      content: '[no reply]\n\n<brief>\nNo answer to go with.\n</brief>',
    });
    expect(noReply).toEqual({ status: 200, body: { posted: false } });
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'The earlier Brief.',
      coversMessageId: earlier.body.id,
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
