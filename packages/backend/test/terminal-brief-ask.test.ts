import { describe, expect, it } from 'vitest';
import { createTestApp, seedConversation } from './helpers.js';

// The terminal attached to a chat with one question waiting.
async function setup() {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  context.store.attach({
    explorationId: conversation.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  const { explorationId, mainForkId } = conversation;
  const feedback = async () =>
    (
      await context.request(`/api/internal/explorations/${explorationId}/feedback`, {
        method: 'POST',
        json: { shimId: 'shim-a', waitMs: 10 },
      })
    ).json();
  const write = (inReplyTo: string, content: string) =>
    context.request(`/api/internal/forks/${mainForkId}/messages`, {
      method: 'POST',
      json: { shimId: 'shim-a', inReplyTo, content },
    });
  context.store.submit(explorationId, mainForkId, 'A question');
  const { forks } = await feedback();
  return { ...context, ...conversation, feedback, write, question: forks[0].inReplyTo as string };
}

describe("the terminal's Brief ask", () => {
  it('comes with the next feedback after an answer that left the Brief behind, once', async () => {
    const { feedback, write, question, mainForkId } = await setup();
    const { messageId } = await (await write(question, 'The answer, with no Brief.')).json();
    const asked = await feedback();
    expect(asked).toMatchObject({ status: 'feedback', forks: [] });
    expect(asked.briefAsks).toEqual([
      {
        forkId: mainForkId,
        inReplyTo: messageId,
        // The ask a runner fork gets; its exact wording is tested there.
        text: expect.stringMatching(
          /^Reply with only this fork's Brief in a <brief> block\b.*: it has none yet\.$/,
        ),
      },
    ]);
    expect(await feedback()).toEqual({ status: 'timeout' });
  });

  it("isn't made after an answer that brings a Brief", async () => {
    const { feedback, write, question } = await setup();
    await write(question, 'The answer.\n\n<brief>\nAnswers questions.\n</brief>');
    expect(await feedback()).toEqual({ status: 'timeout' });
  });

  it('says why, after an answer whose Brief was over the limit', async () => {
    const { feedback, write, question } = await setup();
    await write(question, `The answer.\n\n<brief>\n${'x'.repeat(3_340)}\n</brief>`);
    const [ask] = (await feedback()).briefAsks;
    expect(ask.text).toMatch(/^Your Brief was 3,340 characters, over the 3,000 limit/);
  });

  it('is dropped when the user wrote again before the terminal heard it', async () => {
    const { store, feedback, write, question, explorationId, mainForkId } = await setup();
    await write(question, 'The answer, with no Brief.');
    store.submit(explorationId, mainForkId, 'Another question');
    const result = await feedback();
    expect(result.briefAsks).toEqual([]);
    expect(result.forks[0].briefReminder).toContain('Your last reply had no Brief');
  });

  it('is still made after an update that came after the answer', async () => {
    const { store, feedback, write, question, mainForkId } = await setup();
    const { messageId } = await (await write(question, 'The answer, with no Brief.')).json();

    store.addTerminalUpdate({ shimId: 'shim-a', forkId: mainForkId, content: 'Timer done.' });

    expect((await feedback()).briefAsks).toMatchObject([
      { forkId: mainForkId, inReplyTo: messageId },
    ]);
  });

  it('keeps the Brief that answers it for the answer, not for an update after it', async () => {
    const { store, write, question, mainForkId } = await setup();
    const { messageId } = await (await write(question, 'The answer, with no Brief.')).json();
    store.addTerminalUpdate({ shimId: 'shim-a', forkId: mainForkId, content: 'Timer done.' });

    await write(messageId, '<brief>\nAnswers questions.\n</brief>');

    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Answers questions.',
      coversMessageId: messageId,
    });
  });

  it('is not made to a session that took over before it heard it', async () => {
    const { store, request, write, question, explorationId } = await setup();
    await write(question, 'The answer, with no Brief.');
    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: true });
    const result = await request(`/api/internal/explorations/${explorationId}/feedback`, {
      method: 'POST',
      json: { shimId: 'shim-b', waitMs: 10 },
    });
    expect(await result.json()).toEqual({ status: 'timeout' });
  });

  it('is answered with only a Brief, which is kept and posts nothing', async () => {
    const { store, write, question, mainForkId } = await setup();
    const { messageId } = await (await write(question, 'The answer, with no Brief.')).json();
    const before = store.readFork(mainForkId).messages.length;
    const reply = await write(messageId, '<brief>\nAnswers questions.\n</brief>');
    expect(reply.status).toBe(200);
    expect((await reply.json()).messageId).toBeNull();
    expect(store.readFork(mainForkId).messages).toHaveLength(before);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Answers questions.',
      coversMessageId: messageId,
    });
  });

  it('refuses a Brief over the limit with the reason, and more than a Brief', async () => {
    const { store, write, question, mainForkId } = await setup();
    const { messageId } = await (await write(question, 'The answer, with no Brief.')).json();
    const tooLong = await write(messageId, `<brief>\n${'x'.repeat(3_100)}\n</brief>`);
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).message).toBe(
      'Your Brief was 3,100 characters, over the 3,000 limit: write a shorter one.',
    );
    const more = await write(messageId, 'Another answer.\n\n<brief>\nAnswers.\n</brief>');
    expect(more.status).toBe(400);
    expect((await more.json()).message).toContain('is not awaiting an answer');
    expect(store.forkBrief(mainForkId)).toBeNull();
  });
});
