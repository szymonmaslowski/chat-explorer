import { describe, expect, it } from 'vitest';
import { partCutAfterMs } from '../src/store/answer-parts.js';
import { createTestApp, seedConversation } from './helpers.js';

// The terminal holds the main fork and has a question from the reader to answer.
async function setup() {
  const context = createTestApp({ sessionLeases: true });
  const conversation = seedConversation(context.store);
  const { explorationId, mainForkId } = conversation;
  context.store.attach({
    explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  context.store.submit(explorationId, mainForkId, 'Build it');
  const feedback = await context.hub.waitForFeedback({
    explorationId,
    shimId: 'shim-a',
    waitMs: 10,
  });
  const question = feedback.status === 'feedback' ? feedback.forks[0]!.inReplyTo : '';
  const write = async (inReplyTo: string, content: string) => {
    const response = await context.request(`/api/internal/forks/${mainForkId}/messages`, {
      method: 'POST',
      json: { shimId: 'shim-a', inReplyTo, content },
    });
    return { status: response.status, body: await response.json() };
  };
  const messages = () => context.store.readFork(mainForkId).messages;
  return { ...context, ...conversation, question, write, messages };
}

const brief = '\n\n<brief>\nBuilds it.\n</brief>';

describe("the terminal's further parts of an answer", () => {
  it('posts a final report after a progress message', async () => {
    const { write, question, messages } = await setup();
    await write(question, `On it.${brief}`);

    const final = await write(question, `Done: it builds.${brief}`);

    expect(final.status).toBe(201);
    expect(messages().at(-1)).toMatchObject({ text: 'On it.\n\nDone: it builds.' });
  });

  it('joins a second part to the open answer, published as updated', async () => {
    const { write, question, events, messages } = await setup();
    const first = await write(question, 'On it.');
    const before = events.length;

    const second = await write(question, 'Done.');

    expect(second.body.messageId).toBe(first.body.messageId);
    expect(
      messages()
        .filter((message) => message.role === 'assistant')
        .at(-1)?.text,
    ).toBe('On it.\n\nDone.');
    expect(
      events
        .slice(before)
        .filter((event) => event.type === 'message.added' || event.type === 'message.updated')
        .map((event) => event.type),
    ).toEqual(['message.updated']);
  });

  it('starts a new answer, published as added, once the reader read the open one', async () => {
    const { write, question, store, explorationId, events } = await setup();
    const first = await write(question, 'On it.');
    store.markRead(explorationId, [first.body.messageId]);
    const before = events.length;

    const second = await write(question, 'Done.');

    expect(second.body.messageId).not.toBe(first.body.messageId);
    expect(
      events
        .slice(before)
        .filter((event) => event.type === 'message.added' || event.type === 'message.updated')
        .map((event) => event.type),
    ).toEqual(['message.added']);
  });

  it(`starts a new answer ${partCutAfterMs / 1000} s after the last part`, async () => {
    const { write, question, clock } = await setup();
    const first = await write(question, 'On it.');
    clock.now += partCutAfterMs;

    const second = await write(question, 'Done.');

    expect(second.status).toBe(201);
    expect(second.body.messageId).not.toBe(first.body.messageId);
  });

  it('counts the 30 s from the last part, not the first', async () => {
    const { write, question, clock } = await setup();
    const first = await write(question, 'On it.');
    clock.now += partCutAfterMs - 10_000;
    await write(question, 'Halfway.');
    clock.now += partCutAfterMs - 10_000;

    const third = await write(question, 'Done.');

    expect(third.body.messageId).toBe(first.body.messageId);
  });

  it('refuses the old message as stale once the reader wrote again', async () => {
    const { write, question, store, explorationId, mainForkId } = await setup();
    await write(question, 'On it.');
    store.submit(explorationId, mainForkId, 'Also the docs');
    store.deliverQueued(explorationId);

    const late = await write(question, 'Done.');

    expect(late).toMatchObject({ status: 409, body: { error: 'stale_tip' } });
  });

  it('refuses the old message as stale from a session that took over', async () => {
    const { write, question, store, request, explorationId, mainForkId } = await setup();
    await write(question, 'On it.');
    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: true });

    const late = await request(`/api/internal/forks/${mainForkId}/messages`, {
      method: 'POST',
      json: { shimId: 'shim-b', inReplyTo: question, content: 'Done.' },
    });

    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: 'stale_tip' });
  });

  it('keeps the reply to the Brief ask, naming the answer, posting nothing', async () => {
    const { write, question, store, mainForkId, messages } = await setup();
    const answer = await write(question, 'On it.');
    const count = messages().length;

    const reply = await write(answer.body.messageId, '<brief>\nBuilds it.\n</brief>');

    expect(reply.body).toMatchObject({ messageId: null });
    expect(messages()).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({ text: 'Builds it.' });
  });

  it('keeps the fork held by the terminal, with the steps after a part under its answer', async () => {
    const { write, question, store, request, clock, explorationId } = await setup();
    await write(question, 'On it.');
    clock.now += partCutAfterMs;
    const second = await write(question, 'Halfway.');

    await request('/api/internal/sessions/session-a/steps', {
      method: 'POST',
      json: { texts: [], tool: 'Running pnpm test' },
    });

    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      status: 'working',
      heldByTerminal: true,
    });
    expect(store.snapshot(explorationId).activities.at(-1)).toMatchObject({
      afterMessageId: second.body.messageId,
      text: 'Running pnpm test',
    });
  });
});
