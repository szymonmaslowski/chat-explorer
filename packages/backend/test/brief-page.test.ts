import { describe, expect, it } from 'vitest';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

const withBrief = (answer: string, brief: string) => `${answer}\n\n<brief>\n${brief}\n</brief>`;

describe("a fork's Brief on the page", () => {
  it("comes with the chat, for that chat's forks only", () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    const other = seedConversation(store);
    const reply = store.addRunnerAnswer(mainForkId, withBrief('One.', 'This chat'));
    store.addRunnerAnswer(other.mainForkId, withBrief('One.', 'Another chat'));
    expect(store.snapshot(explorationId).briefs).toEqual([
      expect.objectContaining({ forkId: mainForkId, text: 'This chat', coversMessageId: reply.id }),
    ]);
    expect(store.lightSnapshot(explorationId).briefs).toHaveLength(1);
  });

  it('is sent live when a reply writes it or says it still holds', () => {
    const { store, events } = createTestStore();
    const { mainForkId } = seedConversation(store);
    const first = store.addRunnerAnswer(mainForkId, withBrief('One.', 'Written'));
    const second = store.addRunnerAnswer(mainForkId, 'Two.\n<brief-unchanged/>');
    store.addRunnerAnswer(mainForkId, 'Three, with neither.');
    const sent = events.filter((event) => event.type === 'brief.updated');
    expect(sent).toEqual([
      {
        type: 'brief.updated',
        brief: expect.objectContaining({ text: 'Written', coversMessageId: first.id }),
      },
      {
        type: 'brief.updated',
        brief: expect.objectContaining({ text: 'Written', coversMessageId: second.id }),
      },
    ]);
  });

  it('sends nothing for the unchanged marker on a fork with no Brief', () => {
    const { store, events } = createTestStore();
    const { mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, 'One.\n<brief-unchanged/>');
    expect(events.filter((event) => event.type === 'brief.updated')).toEqual([]);
  });

  it('reaches a device that was away, through the change log', () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    const seq = store.latestChangeSeq();
    const reply = store.addRunnerAnswer(mainForkId, withBrief('One.', 'Caught up'));
    expect(store.changesSince(explorationId, seq).briefs).toEqual([
      expect.objectContaining({ forkId: mainForkId, text: 'Caught up', coversMessageId: reply.id }),
    ]);
    expect(store.changesSince(explorationId, store.latestChangeSeq()).briefs).toEqual([]);
  });

  it('is sent live for a final "[no reply]" Brief kept with an answer of the turn', () => {
    const { store, runs, events } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.submit(explorationId, mainForkId, 'Quick');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    const quick = runs.answer(mainForkId, lease.leaseId, 'The quick part.');
    runs.finalAnswer(
      mainForkId,
      lease.leaseId,
      withBrief('[no reply]', 'After the quick part'),
      handed,
    );
    expect(events.filter((event) => event.type === 'brief.updated')).toEqual([
      {
        type: 'brief.updated',
        brief: expect.objectContaining({ text: 'After the quick part', coversMessageId: quick.id }),
      },
    ]);
  });
});

describe("the reader's ask for a fresh Brief", () => {
  it('is refused for a fork with no session, a working fork and a fork the terminal answers', async () => {
    const { request, store, runs } = createTestApp();
    const { explorationId, mainForkId } = seedConversation(store);
    const ask = async () => request(`/api/forks/${mainForkId}/brief-ask`, { method: 'POST' });

    expect((await ask()).status).toBe(400);
    expect((await (await ask()).json()).error).toBe('invalid');

    store.submit(explorationId, mainForkId, 'A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.recordSession(mainForkId, lease.leaseId, 'session-1');
    const working = await ask();
    expect(working.status).toBe(400);
    expect(await working.text()).toContain('The fork is working');

    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    runs.answer(mainForkId, lease.leaseId, 'An answer.');
    runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });
    expect((await ask()).status).toBe(200);
    expect(runs.hasBriefAsk(mainForkId)).toBe(true);

    store.attach({ explorationId, shimId: 'shim-a', sessionId: 's', takeover: false });
    const terminal = await ask();
    expect(await terminal.text()).toContain('The terminal answers this fork');
  });

  it('is handed to the runner with the newest message, and dropped by a turn that ends', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.submit(explorationId, mainForkId, 'A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.recordSession(mainForkId, lease.leaseId, 'session-1');
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    const answer = runs.answer(mainForkId, lease.leaseId, 'An answer.');
    runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });

    runs.askForBrief(mainForkId);
    expect(runs.takeBriefAsk(mainForkId, lease.leaseId)).toEqual({
      text: "Reply with only this fork's Brief in a <brief> block, at most 3,000 characters: it has none yet.",
      seenUpTo: answer.id,
    });
    expect(runs.takeBriefAsk(mainForkId, lease.leaseId)).toBeNull();
    // Its reply is the Brief alone, so the answer tool posts nothing until that turn ends.
    expect(() => runs.answer(mainForkId, lease.leaseId, 'Posted during the ask.')).toThrow(
      /being asked for its Brief/,
    );
    runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });
    expect(runs.answer(mainForkId, lease.leaseId, 'Posted after it.').content).toBe(
      'Posted after it.',
    );

    runs.askForBrief(mainForkId);
    runs.finishTurn(mainForkId, lease.leaseId, handed);
    expect(runs.hasBriefAsk(mainForkId)).toBe(false);
  });
});
