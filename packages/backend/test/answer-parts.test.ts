import { describe, expect, it } from 'vitest';
import { appendsToOpenAnswer, partCutAfterMs } from '../src/store/answer-parts.js';
import { createTestStore, draft, seedConversation } from './helpers.js';

describe('whether a part goes at the end of the open answer', () => {
  const open = { messageId: 'm1', leaseId: 'lease-a', lastPartAt: 1_000 };
  const next = { leaseId: 'lease-a', tipMessageId: 'm1', openReadAt: null, at: 1_000 + 29_999 };

  it('starts the first answer of a turn, with none open', () => {
    expect(appendsToOpenAnswer(undefined, next)).toBe(false);
  });

  it('appends to the open answer while it ends the fork, is unread and had a part lately', () => {
    expect(appendsToOpenAnswer(open, next)).toBe(true);
  });

  it.each([
    ['the reader read it', { openReadAt: 2_000 }],
    [`${partCutAfterMs / 1000} s passed since its last part`, { at: 1_000 + partCutAfterMs }],
    ['something came after it in the fork', { tipMessageId: 'm2' }],
    ['another lease wrote it', { leaseId: 'lease-b' }],
  ])('starts a new answer once %s', (_cut, changes) => {
    expect(appendsToOpenAnswer(open, { ...next, ...changes })).toBe(false);
  });

  it('counts the 30 s from the last part, not the first', () => {
    const renewed = { ...open, lastPartAt: 20_000 };

    expect(appendsToOpenAnswer(renewed, { ...next, at: 20_000 + 29_000 })).toBe(true);
  });
});

// A runner's turn on the main fork, answering the reader's question.
function setup() {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  const { store, runs } = context;
  store.submit(conversation.explorationId, conversation.mainForkId, 'Two things, please');
  const lease = runs.claim(conversation.mainForkId, 'runner-a')!;
  const [question] = runs.pendingInput(conversation.mainForkId, lease.leaseId);
  const part = (input: { refs?: string[]; text?: string; brief?: string }) =>
    runs.addPart(conversation.mainForkId, lease.leaseId, input);
  const newest = () => store.readFork(conversation.mainForkId).messages.at(-1)!;
  return { ...context, ...conversation, lease, question: question!, part, newest };
}

describe('answering in parts', () => {
  it('refuses a part that replies to an id found in no comment or message of the chat', () => {
    const { part, store, mainForkId } = setup();
    const count = store.readFork(mainForkId).messages.length;

    expect(() => part({ refs: ['zzzzzzzzzz'], text: 'Here.' })).toThrow(
      expect.objectContaining({ code: 'invalid', message: expect.stringContaining('zzzzzzzzzz') }),
    );
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
  });

  it("tags a part with a comment's and a message's id, as the page reads them", () => {
    const { part, store, explorationId, mainForkId, answer, question, newest } = setup();
    const comment = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'Why?',
    });

    part({ refs: [comment.id, question.id], text: 'Because.' });

    expect(newest().text).toBe(`[c:${comment.id}] [m:${question.id}]\n\nBecause.`);
  });

  it('writes a general part without tags', () => {
    const { part, newest } = setup();

    part({ text: 'A general word.' });

    expect(newest()).toMatchObject({ role: 'assistant', text: 'A general word.' });
  });

  it('joins a second part to the first with a blank line, keeping the first as it was', () => {
    const { part, store, mainForkId } = setup();
    const first = 'First part, with  two spaces and a trailing line.\n';
    const count = store.readFork(mainForkId).messages.length;
    const { messageId } = part({ text: first });

    const second = part({ text: 'Second part.' });

    expect(second.messageId).toBe(messageId);
    expect(store.readFork(mainForkId).messages).toHaveLength(count + 1);
    expect(store.readFork(mainForkId).messages.at(-1)!.text).toBe(`${first}\n\nSecond part.`);
  });

  it('starts a new answer for a part after the reader read the open one', () => {
    const { part, store, explorationId } = setup();
    const { messageId } = part({ text: 'First part.' });
    store.markRead(explorationId, [messageId]);

    const second = part({ text: 'Second part.' });

    expect(second.messageId).not.toBe(messageId);
  });

  it('publishes a new answer as added, and a part that grew it as updated, whole', () => {
    const { part, events } = setup();
    const before = events.length;
    const { messageId } = part({ text: 'First part.' });
    part({ text: 'Second part.' });

    const messageEvents = events
      .slice(before)
      .filter((event) => event.type === 'message.added' || event.type === 'message.updated');

    expect(messageEvents).toMatchObject([
      { type: 'message.added', message: { id: messageId, content: 'First part.' } },
      {
        type: 'message.updated',
        message: { id: messageId, content: 'First part.\n\nSecond part.' },
      },
    ]);
  });

  it('keeps a Brief that comes alone with the turn’s newest answer, even once read, leaving its text', () => {
    const { part, store, explorationId, mainForkId, newest } = setup();
    const { messageId } = part({ text: 'The answer.' });
    store.markRead(explorationId, [messageId]);

    part({ brief: 'Answers two things.' });

    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Answers two things.',
      coversMessageId: messageId,
    });
    expect(newest()).toMatchObject({ id: messageId, text: 'The answer.' });
  });

  it('refuses a Brief that comes alone before the turn wrote any answer, saying it was lost', () => {
    const { part, store, mainForkId } = setup();

    expect(() => part({ brief: 'Answers two things.' })).toThrow(
      expect.objectContaining({ code: 'invalid', message: expect.stringContaining('lost') }),
    );
    expect(store.forkBrief(mainForkId)).toBeNull();
  });

  it("replaces a part's Brief with a later part's for the same answer", () => {
    const { part, store, mainForkId } = setup();
    const { messageId } = part({ text: 'First part.', brief: 'Half done.' });

    part({ text: 'Second part.', brief: 'All done.' });

    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'All done.',
      coversMessageId: messageId,
    });
  });

  it('puts the final reply at the end of the open answer, and in a new one after a cut', () => {
    const { part, runs, clock, lease, question, mainForkId } = setup();
    const { messageId } = part({ text: 'A part.' });

    const joined = runs.finalAnswer(mainForkId, lease.leaseId, 'The end.', question.id);
    clock.now += partCutAfterMs;
    const apart = runs.finalAnswer(mainForkId, lease.leaseId, 'A later end.', question.id);

    expect(joined).toMatchObject({ id: messageId, content: 'A part.\n\nThe end.' });
    expect(apart).toMatchObject({ content: 'A later end.' });
    expect(apart!.id).not.toBe(messageId);
  });

  it('starts a new answer for a part after the reader sent a message', () => {
    const { part, store, explorationId, mainForkId } = setup();
    const { messageId } = part({ text: 'First part.' });
    store.submit(explorationId, mainForkId, 'And a third thing');
    store.deliverQueued(explorationId);

    const second = part({ text: 'Second part.' });

    expect(second.messageId).not.toBe(messageId);
  });

  it('starts a new answer in the next turn of the same lease', () => {
    const { part, runs, lease, question, mainForkId } = setup();
    const { messageId } = part({ text: 'First turn.', brief: 'One turn in.' });
    runs.finishTurn(mainForkId, lease.leaseId, question.id);

    const next = part({ text: 'Second turn.' });

    expect(next.messageId).not.toBe(messageId);
  });

  it("gives the grown answer's length in the light load, where the page learns its text is out of date", () => {
    const { part, store, explorationId } = setup();
    const { messageId } = part({ text: 'First part.' });
    part({ text: 'Second part.' });

    const head = store.lightSnapshot(explorationId).messages.find(({ id }) => id === messageId);

    expect(head).toMatchObject({ contentLength: 'First part.\n\nSecond part.'.length });
  });

  it('puts the steps after a part under the answer it went into', () => {
    const { part, runs, lease, question, mainForkId } = setup();
    const { messageId } = part({ text: 'First part.' });
    part({ text: 'Second part.' });

    const step = runs.addActivity(mainForkId, lease.leaseId, {
      afterMessageId: question.id,
      kind: 'tool',
      text: 'Running pnpm test',
    });

    expect(step.afterMessageId).toBe(messageId);
  });
});
