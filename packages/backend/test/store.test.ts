import { describe, expect, it } from 'vitest';
import { withoutTagLines } from '@chat-explorer/shared/answer-tags.js';
import { attachmentLivenessMs } from '../src/store/store.js';
import { createTestStore, draft, seedConversation } from './helpers.js';

function setup() {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  context.store.attach({
    explorationId: conversation.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  return { ...context, ...conversation };
}

describe('paths', () => {
  it('reads a fork from the root to its tip', () => {
    const { store, mainForkId } = setup();
    const read = store.readFork(mainForkId);
    expect(read.messages.map((message) => message.text)).toEqual([
      'Question one',
      'Answer one with some text to quote',
    ]);
    expect(read.omitted).toBeNull();
  });

  it('limits a read to the newest messages and names the omitted forks', () => {
    const { store, mainForkId } = setup();
    const read = store.readFork(mainForkId, 1);
    expect(read.messages).toHaveLength(1);
    expect(read.omitted).toEqual({ count: 1, forks: [{ id: mainForkId, summary: '' }] });
  });

  it('includes the shared history in a new fork path', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'Go deeper here',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, '');
    store.deliverQueued(explorationId);
    const [newFork] = store.pendingForks(explorationId);
    const read = store.readFork(newFork!.forkId);
    expect(read.messages.map((message) => message.id).slice(0, 2)).toEqual([
      store.readFork(mainForkId).messages[0]!.id,
      answer.id,
    ]);
    expect(withoutTagLines(read.messages.at(-1)!.text)).toBe('> some text\nGo deeper here');
  });
});

describe('message senders', () => {
  it('stores who sent each user message: the owner, the factory or the coordinator', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, mainForkId, 'Next question');
    store.deliverQueued(explorationId);
    store.addFactoryMessage(mainForkId, 'The run is Done.');
    store.addSupervisorMessage(side.id, 'Look at the second option too.');

    const senders = Object.fromEntries(
      store
        .snapshot(explorationId)
        .messages.map((message) => [
          withoutTagLines(message.content).split('\n')[0],
          message.sender,
        ]),
    );

    expect(senders).toEqual({
      'Question one': 'user',
      'Answer one with some text to quote': null,
      'Next question': 'user',
      '**From the factory:**': 'factory',
      '**From the main fork:**': 'coordinator',
    });
  });
});

describe('comments', () => {
  it('rejects an anchor on a message the fork view does not show', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'Fork',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, '');
    store.deliverQueued(explorationId);
    const [newFork] = store.pendingForks(explorationId);
    const forkMessageId = newFork!.inReplyTo;
    expect(() =>
      draft(store, explorationId, { messageId: forkMessageId, viewForkId: mainForkId, body: 'x' }),
    ).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('refuses to edit or delete a queued comment', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const comment = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'a',
    });
    store.submit(explorationId, mainForkId, '');
    expect(() => store.updateComment(comment.id, { body: 'b' })).toThrow(
      expect.objectContaining({ code: 'not_draft' }),
    );
    expect(() => store.deleteComment(comment.id)).toThrow(
      expect.objectContaining({ code: 'not_draft' }),
    );
  });
});

describe('submission queue', () => {
  it('queues a submit without creating messages or forks', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, { messageId: answer.id, viewForkId: mainForkId, body: 'inline' });
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, 'global');
    const snapshot = store.snapshot(explorationId);
    expect(snapshot.messages).toHaveLength(2);
    expect(snapshot.forks).toHaveLength(1);
    expect(snapshot.comments.map((comment) => comment.status)).toEqual(['queued', 'queued']);
    expect(snapshot.queuedSubmissions).toHaveLength(1);
  });

  it('submits only the selected drafts and selects the others again for the next Submit', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const on = { messageId: answer.id, viewForkId: mainForkId };
    const sent = draft(store, explorationId, { ...on, body: 'sent' });
    const kept = draft(store, explorationId, { ...on, body: 'kept' });
    expect(kept.selected).toBe(true);
    store.updateComment(kept.id, { selected: false, editBody: 'kept, being edited' });

    store.submit(explorationId, mainForkId, '');
    const comments = new Map(
      store.snapshot(explorationId).comments.map((comment) => [comment.id, comment]),
    );
    expect(comments.get(sent.id)).toMatchObject({ status: 'queued' });
    expect(comments.get(kept.id)).toMatchObject({ status: 'draft', selected: true });

    store.updateComment(kept.id, { selected: false, editBody: null });
    expect(() => store.submit(explorationId, mainForkId, '')).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
  });

  it('rejects an empty submit', () => {
    const { store, explorationId, mainForkId } = setup();
    expect(() => store.submit(explorationId, mainForkId, '  ')).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
  });

  it('merges queued submissions per fork on delivery and creates one fork per fork comment', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'first inline',
    });
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork A',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, 'first message');
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'second inline',
    });
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork B',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, 'second message');

    expect(store.deliverQueued(explorationId)).toBe(true);

    const pending = store.pendingForks(explorationId);
    expect(pending).toHaveLength(3);
    const [main, forkA, forkB] = pending;
    expect(main!.forkId).toBe(mainForkId);
    expect(main!.isNewFork).toBe(false);
    expect(main!.userMessages).toHaveLength(1);
    expect(withoutTagLines(main!.userMessages[0]!.text)).toBe(
      '> some text\nfirst inline\n\n> some text\nsecond inline\n\nfirst message\n\nsecond message',
    );
    expect(forkA!.isNewFork).toBe(true);
    expect(forkA!.baseMessageId).toBe(answer.id);
    expect(forkA!.parentForkId).toBe(mainForkId);
    expect(withoutTagLines(forkA!.userMessages[0]!.text)).toBe('> some text\nfork A');
    expect(withoutTagLines(forkB!.userMessages[0]!.text)).toBe('> some text\nfork B');

    const snapshot = store.snapshot(explorationId);
    expect(snapshot.queuedSubmissions).toHaveLength(0);
    expect(snapshot.comments.every((comment) => comment.status === 'submitted')).toBe(true);
    expect(snapshot.forks.find((fork) => fork.id === forkA!.forkId)!.summary).toBe('fork A');
    expect(store.deliverQueued(explorationId)).toBe(false);
  });

  describe('fork groups', () => {
    function forkComments() {
      const context = setup();
      const { store, explorationId, mainForkId, question, answer } = context;
      const fork = (messageId: string, quote: string, startOffset: number, body: string) =>
        store.createComment(explorationId, {
          messageId,
          viewForkId: mainForkId,
          quote,
          startOffset,
          endOffset: startOffset + quote.length,
          body,
          type: 'fork',
        });
      const later = fork(answer.id, 'some text', 16, 'later');
      const earlier = fork(question.id, 'Question', 0, 'earlier');
      const alone = fork(answer.id, 'Answer', 0, 'alone');
      return { ...context, later, earlier, alone };
    }
    const groupOf = (store: ReturnType<typeof setup>['store'], explorationId: string) =>
      new Map(
        store
          .snapshot(explorationId)
          .comments.map((comment) => [comment.body, comment.forkGroupId]),
      );

    it('starts one fork for joined comments, after the latest quoted message, in text order', () => {
      const { store, explorationId, mainForkId, answer, later, earlier } = forkComments();
      store.joinForkGroup(later.id, { memberIds: [earlier.id], groupId: 'grp0000001' });
      store.submit(explorationId, mainForkId, '');
      store.deliverQueued(explorationId);

      const forks = store.pendingForks(explorationId);
      expect(forks).toHaveLength(2);
      const joined = forks.find((fork) => fork.userMessages[0]!.text.includes('later'))!;
      expect(joined.baseMessageId).toBe(answer.id);
      expect(withoutTagLines(joined.userMessages[0]!.text)).toBe(
        '> Question\nearlier\n\n> some text\nlater',
      );
      const snapshot = store.snapshot(explorationId);
      expect(snapshot.forks.find((fork) => fork.id === joined.forkId)!.summary).toBe('earlier');
    });

    it('moves a picked comment out of its group, which falls apart when one is left', () => {
      const { store, explorationId, later, earlier, alone } = forkComments();
      store.joinForkGroup(later.id, { memberIds: [earlier.id], groupId: 'grp0000001' });
      store.joinForkGroup(alone.id, { memberIds: [earlier.id], groupId: 'grp0000002' });
      expect(groupOf(store, explorationId)).toEqual(
        new Map([
          ['later', null],
          ['earlier', 'grp0000002'],
          ['alone', 'grp0000002'],
        ]),
      );
    });

    it('leaves a group, and drops a comment from it when deleted or made a note', () => {
      const { store, explorationId, later, earlier, alone } = forkComments();
      store.joinForkGroup(later.id, { memberIds: [earlier.id, alone.id], groupId: 'grp0000001' });
      store.leaveForkGroup(alone.id);
      expect(groupOf(store, explorationId).get('alone')).toBeNull();
      expect(groupOf(store, explorationId).get('later')).toBe('grp0000001');

      store.updateComment(earlier.id, { type: 'note' });
      expect(groupOf(store, explorationId).get('later')).toBeNull();
      store.joinForkGroup(later.id, { memberIds: [alone.id], groupId: 'grp0000003' });
      store.deleteComment(alone.id);
      expect(groupOf(store, explorationId).get('later')).toBeNull();
    });

    it('takes a plain comment into the group fork, and gives it back to the reply when it leaves', () => {
      const { store, explorationId, mainForkId, answer, later } = forkComments();
      const plain = draft(store, explorationId, {
        messageId: answer.id,
        viewForkId: mainForkId,
        body: 'plain',
      });
      store.joinForkGroup(later.id, { memberIds: [plain.id], groupId: 'grp0000001' });
      store.submit(explorationId, mainForkId, 'Next');
      store.deliverQueued(explorationId);

      const forks = store.pendingForks(explorationId);
      const main = forks.find((fork) => fork.forkId === mainForkId)!;
      expect(withoutTagLines(main.userMessages[0]!.text)).toBe('Next');
      const joined = forks.find((fork) => fork.userMessages[0]!.text.includes('plain'))!;
      expect(withoutTagLines(joined.userMessages[0]!.text)).toBe(
        '> some text\nlater\n\n> some text\nplain',
      );
    });

    it('lets a plain comment that left go back into the reply', () => {
      const { store, explorationId, mainForkId, answer, later } = forkComments();
      const plain = draft(store, explorationId, {
        messageId: answer.id,
        viewForkId: mainForkId,
        body: 'plain',
      });
      store.joinForkGroup(later.id, { memberIds: [plain.id], groupId: 'grp0000001' });
      store.leaveForkGroup(plain.id);
      store.submit(explorationId, mainForkId, '');
      store.deliverQueued(explorationId);
      const main = store.pendingForks(explorationId).find((fork) => fork.forkId === mainForkId)!;
      expect(withoutTagLines(main.userMessages[0]!.text)).toBe('> some text\nplain');
    });

    it('ungroups a whole group, and refuses to join a note', () => {
      const { store, explorationId, mainForkId, answer, later, earlier, alone } = forkComments();
      store.joinForkGroup(later.id, { memberIds: [earlier.id, alone.id], groupId: 'grp0000001' });
      store.ungroupForkGroup('grp0000001');
      expect([...groupOf(store, explorationId).values()]).toEqual([null, null, null]);

      const note = store.createComment(explorationId, {
        messageId: answer.id,
        viewForkId: mainForkId,
        quote: 'some text',
        startOffset: 16,
        endOffset: 25,
        body: 'note',
        type: 'note',
      });
      expect(() => store.joinForkGroup(later.id, { memberIds: [note.id] })).toThrow(
        expect.objectContaining({ code: 'invalid' }),
      );
    });

    it('sends the whole group with Fork now on any of its comments', () => {
      const { store, explorationId, later, earlier } = forkComments();
      store.joinForkGroup(later.id, { memberIds: [earlier.id], groupId: 'grp0000001' });
      store.forkNow(earlier.id);
      const statuses = new Map(
        store.snapshot(explorationId).comments.map((comment) => [comment.body, comment.status]),
      );
      expect(statuses).toEqual(
        new Map([
          ['later', 'queued'],
          ['earlier', 'queued'],
          ['alone', 'draft'],
        ]),
      );
    });
  });

  it('sends a general comment as its text alone, inline or as a new fork', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const general = (body: string, type: 'inline' | 'fork') =>
      store.createComment(explorationId, {
        messageId: answer.id,
        viewForkId: mainForkId,
        quote: '',
        startOffset: 0,
        endOffset: 0,
        body,
        type,
      });
    general('Overall, keep it short', 'inline');
    general('Try another approach', 'fork');
    store.submit(explorationId, mainForkId, 'Next question');
    store.deliverQueued(explorationId);

    const [main, fork] = store.pendingForks(explorationId);
    expect(withoutTagLines(main!.userMessages[0]!.text)).toBe(
      'Overall, keep it short\n\nNext question',
    );
    expect(fork!.isNewFork).toBe(true);
    expect(fork!.baseMessageId).toBe(answer.id);
    expect(withoutTagLines(fork!.userMessages[0]!.text)).toBe('Try another approach');
  });

  it('refuses a general comment with offsets, or a quoted one with them out of order', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const comment = (quote: string, startOffset: number, endOffset: number) => () =>
      store.createComment(explorationId, {
        messageId: answer.id,
        viewForkId: mainForkId,
        quote,
        startOffset,
        endOffset,
        body: 'x',
      });
    expect(comment('', 0, 4)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(comment('some', 4, 4)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('starts a new fork from a reply, leaving the current fork as it was', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, { messageId: answer.id, viewForkId: mainForkId, body: 'inline' });
    const submission = store.submit(explorationId, mainForkId, 'What about Redis?', {
      newFork: true,
    });
    expect(submission.newFork).toBe(true);
    store.submit(explorationId, mainForkId, 'Carry on here');

    store.deliverQueued(explorationId);

    const [main, newFork] = store.pendingForks(explorationId);
    expect(main!.forkId).toBe(mainForkId);
    expect(main!.userMessages.map((message) => message.text)).toEqual(['Carry on here']);
    expect(newFork!.isNewFork).toBe(true);
    expect(newFork!.parentForkId).toBe(mainForkId);
    expect(newFork!.baseMessageId).toBe(answer.id);
    expect(withoutTagLines(newFork!.userMessages[0]!.text)).toBe(
      '> some text\ninline\n\nWhat about Redis?',
    );
    const snapshot = store.snapshot(explorationId);
    const created = snapshot.forks.find((fork) => fork.id === newFork!.forkId)!;
    expect(created.summary).toBe('What about Redis?');
    expect(created.originCommentId).toBeNull();
    expect(snapshot.comments[0]!.createdForkId).toBe(created.id);
  });

  it("starts an empty fork after one of Claude's answers, where the first message replies to it", () => {
    const { store, explorationId, mainForkId, question, answer } = setup();
    const fork = store.forkAtAnswer(answer.id, { forkId: 'fork_frk0000001' });
    expect(fork).toMatchObject({
      id: 'fork_frk0000001',
      parentForkId: mainForkId,
      baseMessageId: answer.id,
      tipMessageId: null,
      summary: 'Answer one with some text to quote',
    });
    expect(store.forkAtAnswer(answer.id, { forkId: 'fork_frk0000001' })).toEqual(fork);
    expect(() => store.forkAtAnswer(question.id)).toThrow("Only one of Claude's answers");

    store.submit(explorationId, fork.id, 'Go on from here');
    store.deliverQueued(explorationId);

    const [pending] = store.pendingForks(explorationId);
    expect(pending).toMatchObject({ forkId: fork.id, isNewFork: true, baseMessageId: answer.id });
    expect(store.readFork(fork.id).messages.map((message) => message.text)).toEqual([
      'Question one',
      'Answer one with some text to quote',
      'Go on from here',
    ]);
  });

  it('refuses a new fork with nothing but fork comments', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork',
      type: 'fork',
    });
    expect(() => store.submit(explorationId, mainForkId, '', { newFork: true })).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
  });

  it('sends one fork comment on its own, leaving the other drafts and the reply box', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const inline = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'inline',
    });
    const fork = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork now',
      type: 'fork',
    });
    store.saveReplyDraft(mainForkId, { text: 'still typing', newFork: false, fileIds: [] });

    const submission = store.forkNow(fork.id);

    expect(submission).toMatchObject({ forkId: mainForkId, globalMessage: '', newFork: false });
    let snapshot = store.snapshot(explorationId);
    const statusOf = (commentId: string) =>
      snapshot.comments.find((comment) => comment.id === commentId)!.status;
    expect(statusOf(inline.id)).toBe('draft');
    expect(statusOf(fork.id)).toBe('queued');
    expect(snapshot.replyDrafts.map((replyDraft) => replyDraft.text)).toEqual(['still typing']);

    store.deliverQueued(explorationId);

    const pending = store.pendingForks(explorationId);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.isNewFork).toBe(true);
    expect(withoutTagLines(pending[0]!.userMessages[0]!.text)).toBe('> some text\nfork now');
    snapshot = store.snapshot(explorationId);
    expect(statusOf(fork.id)).toBe('submitted');
    expect(statusOf(inline.id)).toBe('draft');
  });

  it('refuses Fork now on an inline comment or one being edited', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const inline = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'inline',
    });
    const fork = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork',
      type: 'fork',
    });
    store.updateComment(fork.id, { editBody: 'fork, changed' });
    expect(() => store.forkNow(inline.id)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => store.forkNow(fork.id)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('restores drafts and returns the message when a queued submission is cancelled', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, { messageId: answer.id, viewForkId: mainForkId, body: 'inline' });
    const submission = store.submit(explorationId, mainForkId, 'global');
    expect(store.cancelSubmission(submission.id)).toEqual({
      globalMessage: 'global',
      newFork: false,
      boardColumnChoice: null,
      files: [],
    });
    const snapshot = store.snapshot(explorationId);
    expect(snapshot.comments.map((comment) => [comment.status, comment.submissionId])).toEqual([
      ['draft', null],
    ]);
    expect(snapshot.queuedSubmissions).toHaveLength(0);
  });

  it('refuses to cancel a submission that was already delivered', () => {
    const { store, explorationId, mainForkId } = setup();
    const submission = store.submit(explorationId, mainForkId, 'global');
    store.deliverQueued(explorationId);
    expect(() => store.cancelSubmission(submission.id)).toThrow(
      expect.objectContaining({ code: 'already_sent' }),
    );
  });

  it('tells which message each pending fork answers', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'Go deeper',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, 'Carry on here');
    store.deliverQueued(explorationId);
    const [main, newFork] = store.pendingForks(explorationId);
    expect(main!.repliesTo).toEqual({
      messageId: answer.id,
      excerpt: 'Answer one with some text to quote',
    });
    expect(newFork!.repliesTo!.messageId).toBe(answer.id);
  });

  it('returns every unanswered user message of a fork that was skipped', () => {
    const { store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'one');
    store.deliverQueued(explorationId);
    store.submit(explorationId, mainForkId, 'two');
    store.deliverQueued(explorationId);
    const [main] = store.pendingForks(explorationId);
    expect(main!.userMessages.map((message) => message.text)).toEqual(['one', 'two']);
    expect(main!.inReplyTo).toBe(main!.userMessages[1]!.id);
  });
});

describe('answers', () => {
  it('appends an answer only when inReplyTo is the current tip', () => {
    const { store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'one');
    store.deliverQueued(explorationId);
    const [main] = store.pendingForks(explorationId);
    expect(() =>
      store.addAssistantMessage({
        shimId: 'shim-a',
        forkId: mainForkId,
        inReplyTo: 'other',
        content: 'x',
      }),
    ).toThrow(expect.objectContaining({ code: 'stale_tip' }));
    store.addAssistantMessage({
      shimId: 'shim-a',
      forkId: mainForkId,
      inReplyTo: main!.inReplyTo,
      content: 'Answer two',
    });
    expect(store.pendingForks(explorationId)).toHaveLength(0);
    expect(store.forkMap(explorationId)[0]!.awaitingAnswer).toBe(false);
  });

  it('refuses an answer from a session that is not attached', () => {
    const { store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'one');
    store.deliverQueued(explorationId);
    const [main] = store.pendingForks(explorationId);
    expect(() =>
      store.addAssistantMessage({
        shimId: 'shim-b',
        forkId: mainForkId,
        inReplyTo: main!.inReplyTo,
        content: 'x',
      }),
    ).toThrow(expect.objectContaining({ code: 'detached' }));
  });

  it('marks a fork as awaiting an answer while its tip is a user message', () => {
    const { store, explorationId, mainForkId } = setup();
    expect(store.forkMap(explorationId)[0]!.awaitingAnswer).toBe(false);
    store.submit(explorationId, mainForkId, 'one');
    expect(store.forkMap(explorationId)[0]!.awaitingAnswer).toBe(false);
    store.deliverQueued(explorationId);
    expect(store.forkMap(explorationId)[0]).toMatchObject({
      awaitingAnswer: true,
      messageCount: 3,
    });
  });
});

describe('terminal updates', () => {
  // The main fork with a question from the reader it hasn't answered yet.
  function setupWithQuestion() {
    const context = setup();
    context.store.submit(context.explorationId, context.mainForkId, 'Start a timer');
    context.store.deliverQueued(context.explorationId);
    const question = context.store.readFork(context.mainForkId).messages.at(-1)!;
    return { ...context, question };
  }
  const postUpdate = (
    store: ReturnType<typeof setup>['store'],
    forkId: string,
    content = 'The timer is done.',
  ) => store.addTerminalUpdate({ shimId: 'shim-a', forkId, content });

  it.each([
    ['a user message', setupWithQuestion],
    ['an answer', setup],
  ])('goes after %s, marked as an update', (_tip, arrange) => {
    const { store, mainForkId } = arrange();
    const tipBefore = store.fork(mainForkId).tipMessageId;

    const update = postUpdate(store, mainForkId);

    expect(update).toMatchObject({
      role: 'assistant',
      kind: 'update',
      parentId: tipBefore,
      readAt: null,
    });
    expect(store.readFork(mainForkId).messages.at(-1)).toEqual({
      id: update.id,
      forkId: mainForkId,
      role: 'assistant',
      text: 'The timer is done.',
      kind: 'update',
      createdAt: update.createdAt,
    });
  });

  it.each([
    ['a Brief block', 'Timer done.\n\n<brief>\nWatches a timer.\n</brief>'],
    ['the unchanged marker', 'Timer done.\n\n<brief-unchanged/>'],
  ])('refuses an update that ends with %s, and keeps the Brief as it was', (_ending, content) => {
    const { store, mainForkId } = setup();
    store.addRunnerAnswer(mainForkId, 'More.\n\n<brief>\nThe main thread.\n</brief>');
    const before = store.forkBrief(mainForkId);

    expect(() => postUpdate(store, mainForkId, content)).toThrow(
      expect.objectContaining({
        code: 'invalid',
        message: expect.stringContaining("can't carry a Brief"),
      }),
    );
    expect(store.forkBrief(mainForkId)).toEqual(before);
  });

  it('refuses an update from a session that is not attached', () => {
    const { store, mainForkId } = setup();

    expect(() =>
      store.addTerminalUpdate({ shimId: 'shim-b', forkId: mainForkId, content: 'Done.' }),
    ).toThrow(expect.objectContaining({ code: 'detached' }));
  });

  it('leaves a fork that ends with a user message waiting for its answer', () => {
    const { store, explorationId, mainForkId, question } = setupWithQuestion();

    postUpdate(store, mainForkId);

    expect(store.forkMap(explorationId)[0]!.awaitingAnswer).toBe(true);
    expect(store.pendingForks(explorationId)).toMatchObject([
      { forkId: mainForkId, inReplyTo: question.id, userMessages: [{ text: 'Start a timer' }] },
    ]);
  });

  it('keeps the user messages on both sides of an update waiting for one reply', () => {
    const { store, explorationId, mainForkId } = setupWithQuestion();
    postUpdate(store, mainForkId);
    store.submit(explorationId, mainForkId, 'And another one');
    store.deliverQueued(explorationId);

    const [pending] = store.pendingForks(explorationId);

    expect(pending).toMatchObject({
      userMessages: [{ text: 'Start a timer' }, { text: 'And another one' }],
      repliesTo: { excerpt: 'Answer one with some text to quote' },
    });
  });

  it('lets the reply answer the user message the update came after', () => {
    const { store, explorationId, mainForkId, question } = setupWithQuestion();
    const update = postUpdate(store, mainForkId);

    const reply = store.addTerminalReply({
      shimId: 'shim-a',
      forkId: mainForkId,
      inReplyTo: question.id,
      content: 'Started it.',
    });

    expect(reply).toMatchObject({ kind: 'reply', parentId: update.id });
    expect(store.forkMap(explorationId)[0]!.awaitingAnswer).toBe(false);
  });

  it('keeps a reply that names the update as stale', () => {
    const { store, mainForkId, question } = setupWithQuestion();
    const update = postUpdate(store, mainForkId);

    expect(() =>
      store.addTerminalReply({
        shimId: 'shim-a',
        forkId: mainForkId,
        inReplyTo: update.id,
        content: 'Started it.',
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'stale_tip',
        message: expect.stringContaining(`ends with message ${question.id}`),
      }),
    );
  });

  it('asks for no Brief of its own in the next reply', () => {
    const { store, mainForkId } = setup();
    store.addRunnerAnswer(mainForkId, 'More.\n\n<brief>\nThe main thread.\n</brief>');

    postUpdate(store, mainForkId);

    expect(store.briefReminder(mainForkId)).toBeNull();
  });
});

describe('attachment', () => {
  it('refuses a second live session unless it takes over', () => {
    const { store, explorationId } = setup();
    const attachB = (takeover: boolean) =>
      store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover });
    expect(() => attachB(false)).toThrow(expect.objectContaining({ code: 'attached_elsewhere' }));
    attachB(true);
    expect(store.attachment(explorationId)).toMatchObject({
      shimId: 'shim-b',
      sessionId: 'session-b',
    });
  });

  it('frees an attachment whose heartbeats stopped', () => {
    const { store, explorationId, clock } = setup();
    clock.now += attachmentLivenessMs + 1;
    store.attach({ explorationId, shimId: 'shim-b', sessionId: 'session-b', takeover: false });
    expect(store.attachment(explorationId)?.shimId).toBe('shim-b');
  });

  it('keeps an attachment alive with heartbeats', () => {
    const { store, explorationId, clock } = setup();
    clock.now += attachmentLivenessMs - 1;
    store.heartbeat('shim-a');
    clock.now += attachmentLivenessMs - 1;
    expect(store.attachment(explorationId)?.live).toBe(true);
  });

  it('finds the exploration attached to a Claude session', () => {
    const { store, explorationId } = setup();
    expect(store.explorationForSession('session-a')?.id).toBe(explorationId);
    expect(store.explorationForSession('unknown')).toBeNull();
  });
});

describe('archive and delete', () => {
  const listed = (store: ReturnType<typeof setup>['store']) => ({
    active: store.listExplorations().map((exploration) => exploration.id),
    archived: store.listExplorations('archived').map((exploration) => exploration.id),
    deleted: store.listExplorations('deleted').map((exploration) => exploration.id),
  });

  it('takes an archived exploration out of the list and keeps it usable', () => {
    const { store, clock, explorationId, mainForkId, answer } = setup();
    clock.now += 1000;
    expect(store.archiveExploration(explorationId).archivedAt).toBe(clock.now);
    expect(listed(store)).toEqual({ active: [], archived: [explorationId], deleted: [] });
    expect(store.attachment(explorationId)).toMatchObject({ shimId: 'shim-a' });
    expect(store.snapshot(explorationId).exploration.archivedAt).toBe(clock.now);
    store.submit(explorationId, mainForkId, 'more');
    draft(store, explorationId, { messageId: answer.id, viewForkId: mainForkId, body: 'x' });
    expect(store.snapshot(explorationId).exploration.archivedAt).toBe(clock.now);

    store.unarchiveExploration(explorationId);
    expect(listed(store).active).toEqual([explorationId]);
  });

  it('creates an exploration already archived', () => {
    const { store, clock } = setup();
    const { exploration } = store.createExploration({ archived: true });
    expect(exploration.archivedAt).toBe(clock.now);
    expect(listed(store).archived).toContain(exploration.id);
  });

  it('hides a deleted exploration and restores it as archived', () => {
    const { store, explorationId } = setup();
    store.archiveExploration(explorationId);
    store.deleteExploration(explorationId);
    expect(listed(store)).toEqual({ active: [], archived: [], deleted: [explorationId] });
    expect(store.hasExploration(explorationId)).toBe(false);
    expect(() => store.snapshot(explorationId)).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );

    store.restoreExploration(explorationId);
    expect(listed(store)).toEqual({ active: [], archived: [explorationId], deleted: [] });
  });

  it('restores an exploration deleted while active as archived too', () => {
    const { store, explorationId } = setup();
    store.deleteExploration(explorationId);
    expect(store.restoreExploration(explorationId).archivedAt).not.toBeNull();
  });

  it('purges every row of the exploration', () => {
    const { store, database, explorationId, mainForkId, answer } = setup();
    draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork',
      type: 'fork',
    });
    store.submit(explorationId, mainForkId, 'message');
    store.deliverQueued(explorationId);
    store.deleteExploration(explorationId);
    store.purgeExploration(explorationId);
    for (const table of ['explorations', 'forks', 'messages', 'comments', 'submissions']) {
      expect(database.get<{ count: number }>(`SELECT count(*) AS count FROM ${table}`)!.count).toBe(
        0,
      );
    }
  });
});

describe('archiving a fork', () => {
  function forkFrom(
    store: ReturnType<typeof setup>['store'],
    explorationId: string,
    parentForkId: string,
    message: string,
  ) {
    store.submit(explorationId, parentForkId, message, { newFork: true });
    store.deliverQueued(explorationId);
    return store.snapshot(explorationId).forks.find((fork) => fork.summary === message)!;
  }

  it('makes only that fork read only until it is restored', () => {
    const { store, clock, explorationId, mainForkId, answer } = setup();
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    const grandchild = forkFrom(store, explorationId, child.id, 'Grandchild');
    expect(store.listExplorations()[0]!.forkCount).toBe(3);

    clock.now += 1000;
    expect(store.archiveFork(child.id).archivedAt).toBe(clock.now);
    expect(store.listExplorations()[0]!.forkCount).toBe(2);
    expect(() => store.submit(explorationId, child.id, 'more')).toThrow(
      expect.objectContaining({ code: 'archived' }),
    );
    expect(() =>
      draft(store, explorationId, { messageId: answer.id, viewForkId: child.id, body: 'x' }),
    ).toThrow(expect.objectContaining({ code: 'archived' }));
    store.saveReplyDraft(child.id, { text: 'Typed just before', newFork: false, fileIds: [] });
    store.submit(explorationId, mainForkId, 'Main goes on');
    // The fork below keeps its own state: it is neither archived nor read only.
    store.submit(explorationId, grandchild.id, 'Grandchild goes on');
    const after = store.snapshot(explorationId).forks;
    expect(after.find((fork) => fork.id === grandchild.id)!.archivedAt).toBeNull();

    expect(store.unarchiveFork(child.id).archivedAt).toBeNull();
    expect(store.listExplorations()[0]!.forkCount).toBe(3);
    store.submit(explorationId, child.id, 'more');
  });

  it('archives a fork below without touching the fork above', () => {
    const { store, explorationId, mainForkId } = setup();
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    const grandchild = forkFrom(store, explorationId, child.id, 'Grandchild');

    store.archiveFork(grandchild.id);
    const forks = store.snapshot(explorationId).forks;
    expect(forks.find((fork) => fork.id === child.id)!.archivedAt).toBeNull();
    expect(store.listExplorations()[0]!.forkCount).toBe(2);
    store.submit(explorationId, child.id, 'Child goes on');
  });

  it('archives a fork whose child has a queued message, and still delivers it', () => {
    const { store, explorationId, mainForkId } = setup();
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    const grandchild = forkFrom(store, explorationId, child.id, 'Grandchild');
    const waiting = store.submit(explorationId, grandchild.id, 'Still waiting');
    expect(store.archiveFork(child.id).archivedAt).not.toBeNull();
    store.deliverQueued(explorationId);
    expect(store.queuedSubmissions(explorationId).map((each) => each.id)).not.toContain(waiting.id);
  });

  it('grows no new fork from an archived fork, even from a live fork below it', () => {
    const { store, explorationId, mainForkId } = setup();
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    const grandchild = forkFrom(store, explorationId, child.id, 'Grandchild');
    const childMessage = store
      .readFork(grandchild.id)
      .messages.find((message) => message.forkId === child.id)!;
    const queued = draft(store, explorationId, {
      messageId: childMessage.id,
      viewForkId: grandchild.id,
      body: 'Asked before archiving',
      type: 'fork',
    });
    store.forkNow(queued.id);
    const later = draft(store, explorationId, {
      messageId: childMessage.id,
      viewForkId: grandchild.id,
      body: 'Drafted before archiving',
      type: 'fork',
    });
    store.archiveFork(child.id);

    const fromArchived = { messageId: childMessage.id, viewForkId: grandchild.id, body: 'x' };
    expect(() => draft(store, explorationId, { ...fromArchived, type: 'fork' })).toThrow(
      expect.objectContaining({ code: 'archived' }),
    );
    const inline = draft(store, explorationId, fromArchived);
    expect(() => store.updateComment(inline.id, { type: 'fork' })).toThrow(
      expect.objectContaining({ code: 'archived' }),
    );
    // A fork comment drafted before the archiving can still be edited: autosave sends its type too.
    store.updateComment(later.id, { body: 'Edited after archiving', editBody: null, type: 'fork' });
    expect(() => store.forkNow(later.id)).toThrow(expect.objectContaining({ code: 'archived' }));
    store.updateComment(inline.id, { selected: false });
    expect(() => store.submit(explorationId, grandchild.id, '')).toThrow(
      expect.objectContaining({ code: 'archived' }),
    );
    // The fork asked for before archiving is still made, so delivery goes on.
    store.deliverQueued(explorationId);
    expect(store.queuedSubmissions(explorationId)).toEqual([]);
    const fromChild = store
      .snapshot(explorationId)
      .forks.filter((fork) => fork.parentForkId === child.id && fork.id !== grandchild.id);
    expect(fromChild.map((fork) => fork.originCommentId)).toEqual([queued.id]);
  });

  it('refuses the main fork and a fork with a queued message', () => {
    const { store, explorationId, mainForkId } = setup();
    expect(() => store.archiveFork(mainForkId)).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    store.submit(explorationId, child.id, 'Still waiting', { newFork: true });
    expect(() => store.archiveFork(child.id)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('collapses a fork out of the map, and its parent brings back its collapsed children', () => {
    const { store, events, explorationId, mainForkId } = setup();
    const child = forkFrom(store, explorationId, mainForkId, 'Child');
    const other = forkFrom(store, explorationId, mainForkId, 'Other');
    const grandchild = forkFrom(store, explorationId, child.id, 'Grandchild');
    expect(() => store.collapseFork(mainForkId)).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );

    expect(store.collapseFork(child.id).collapsed).toBe(true);
    store.collapseFork(other.id);
    store.collapseFork(grandchild.id);
    expect(events.at(-1)).toMatchObject({ type: 'fork.updated', fork: { id: grandchild.id } });
    store.submit(explorationId, child.id, 'Still usable');

    expect(
      store
        .expandCollapsedChildren(mainForkId)
        .map((fork) => fork.id)
        .sort(),
    ).toEqual([child.id, other.id].sort());
    const collapsed = store
      .snapshot(explorationId)
      .forks.filter((fork) => fork.collapsed)
      .map((fork) => fork.id);
    expect(collapsed).toEqual([grandchild.id]);
  });
});

describe('splitting a fork', () => {
  function converse(
    store: ReturnType<typeof setup>['store'],
    explorationId: string,
    forkId: string,
    question: string,
  ) {
    store.submit(explorationId, forkId, question);
    store.deliverQueued(explorationId);
    const inReplyTo = store.readFork(forkId).messages.at(-1)!.id;
    store.addAssistantMessage({
      shimId: 'shim-a',
      forkId,
      inReplyTo,
      content: `${question} answered`,
    });
    return inReplyTo;
  }

  it('moves a message and the ones after it into a new fork, with what hangs on them', () => {
    const { store, events, explorationId, mainForkId, answer } = setup();
    const second = converse(store, explorationId, mainForkId, 'Second question');
    const secondAnswer = store.readFork(mainForkId).messages.at(-1)!.id;
    const third = converse(store, explorationId, mainForkId, 'Third question');
    const bookmark = store.createBookmark(explorationId, {
      forkId: mainForkId,
      messageId: secondAnswer,
      quote: 'Second',
      startOffset: 0,
      endOffset: 6,
    });
    const kept = store.createBookmark(explorationId, {
      forkId: mainForkId,
      messageId: answer.id,
      quote: 'Answer',
      startOffset: 0,
      endOffset: 6,
    });
    store.submit(explorationId, mainForkId, 'A child', { newFork: true });
    store.deliverQueued(explorationId);
    const child = store.snapshot(explorationId).forks.find((fork) => fork.summary === 'A child')!;

    const { fork: split } = store.splitFork(second, { forkId: 'splitfork1' });

    expect(split).toMatchObject({
      id: 'splitfork1',
      parentForkId: mainForkId,
      baseMessageId: answer.id,
      summary: 'Second question',
      needsSummary: true,
    });
    expect(store.readFork(mainForkId).messages.map((message) => message.id)).toEqual([
      store.readFork(mainForkId).messages[0]!.id,
      answer.id,
    ]);
    const moved = store
      .readFork(split.id)
      .messages.filter((message) => message.forkId === split.id);
    expect(moved.map((message) => message.id)).toEqual([second, secondAnswer, third, moved[3]!.id]);
    const snapshot = store.snapshot(explorationId);
    expect(snapshot.forks.find((fork) => fork.id === child.id)!.parentForkId).toBe(split.id);
    expect(snapshot.bookmarks.find((row) => row.id === bookmark.id)!.forkId).toBe(split.id);
    expect(snapshot.bookmarks.find((row) => row.id === kept.id)!.forkId).toBe(mainForkId);
    expect(events.at(-1)).toMatchObject({
      type: 'fork.split',
      fork: { id: split.id },
      bookmarks: [{ id: bookmark.id }],
    });
    expect(store.splitFork(second, { forkId: 'splitfork1' }).fork).toEqual(split);

    const pendingSplit = () =>
      store.pendingForks(explorationId).find((fork) => fork.forkId === split.id);
    expect(pendingSplit()).toBeUndefined();
    store.submit(explorationId, split.id, 'Go on');
    store.deliverQueued(explorationId);
    expect(pendingSplit()).toMatchObject({ isNewFork: true });
    store.updateForkSummary({ forkId: split.id, summary: 'Named' });
    expect(pendingSplit()).toMatchObject({ isNewFork: false });
  });

  it("refuses Claude's answers, a fork's first message and a fork awaiting an answer", () => {
    const { store, explorationId, mainForkId, question, answer } = setup();
    expect(() => store.splitFork(question.id)).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    expect(() => store.splitFork(answer.id)).toThrow(expect.objectContaining({ code: 'invalid' }));

    const second = converse(store, explorationId, mainForkId, 'Second question');
    store.submit(explorationId, mainForkId, 'Waiting');
    store.deliverQueued(explorationId);
    expect(() => store.splitFork(second)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });
});

describe('changes the page queued while offline', () => {
  it('creates a comment with the id the page made, once however often it is sent', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const comment = {
      id: 'k3m9p2v7xa',
      messageId: answer.id,
      viewForkId: mainForkId,
      quote: 'some text',
      startOffset: 16,
      endOffset: 25,
      body: 'Written offline',
    };
    expect(store.createComment(explorationId, comment).id).toBe('k3m9p2v7xa');
    store.updateComment('k3m9p2v7xa', { body: 'Changed after' });
    expect(store.createComment(explorationId, comment).body).toBe('Changed after');
    expect(store.snapshot(explorationId).comments).toHaveLength(1);
  });

  it('queues a submission with the id the page made, once however often it is sent', () => {
    const { store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Sent offline', { id: 'q8r2t5w9zb' });
    store.submit(explorationId, mainForkId, 'Sent offline', { id: 'q8r2t5w9zb' });
    expect(store.snapshot(explorationId).queuedSubmissions.map(({ id }) => id)).toEqual([
      'q8r2t5w9zb',
    ]);
  });

  it('starts a fork now with the id the page made, once however often it is sent', () => {
    const { store, explorationId, mainForkId, answer } = setup();
    const fork = draft(store, explorationId, {
      messageId: answer.id,
      viewForkId: mainForkId,
      body: 'fork',
      type: 'fork',
    });
    store.forkNow(fork.id, { id: 'q8r2t5w9zb' });
    store.forkNow(fork.id, { id: 'q8r2t5w9zb' });
    expect(store.snapshot(explorationId).queuedSubmissions.map(({ id }) => id)).toEqual([
      'q8r2t5w9zb',
    ]);
  });

  it('refuses an id another chat already uses', () => {
    const { store, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Mine', { id: 'q8r2t5w9zb' });
    const other = seedConversation(store);
    expect(() =>
      store.submit(other.explorationId, other.mainForkId, 'Theirs', { id: 'q8r2t5w9zb' }),
    ).toThrow(expect.objectContaining({ code: 'invalid' }));
  });
});

describe('imported messages', () => {
  it('keep the time they were written, and the chat counts as updated by the import', () => {
    const { store, clock } = createTestStore();
    const written = clock.now - 3 * 24 * 60 * 60 * 1000;
    const { exploration } = store.createExploration({
      messages: [
        { role: 'user', content: 'Old question', createdAt: written },
        { role: 'assistant', content: 'Old answer', createdAt: written + 60_000 },
      ],
    });
    const snapshot = store.snapshot(exploration.id);
    expect(snapshot.messages.map(({ createdAt }) => createdAt)).toEqual([
      written,
      written + 60_000,
    ]);
    expect(snapshot.exploration.updatedAt).toBe(clock.now);
  });
});
