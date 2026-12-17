import { describe, expect, it } from 'vitest';
import { briefStaleAfter } from '@chat-explorer/shared/brief.js';
import { StoreError } from '../src/store/errors.js';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

const withBrief = (answer: string, brief: string) => `${answer}\n\n<brief>\n${brief}\n</brief>`;

function ask(
  store: ReturnType<typeof createTestStore>['store'],
  explorationId: string,
  forkId: string,
  text: string,
) {
  store.submit(explorationId, forkId, text);
  store.deliverQueued(explorationId);
  return store.readFork(forkId).messages.at(-1)!;
}

describe('fork briefs', () => {
  it('has no Brief for a fork until a reply brings one', () => {
    const { store } = createTestStore();
    const { mainForkId } = seedConversation(store);
    expect(store.forkBrief(mainForkId)).toBeNull();
    store.addRunnerAnswer(mainForkId, 'A reply without one.');
    expect(store.forkBrief(mainForkId)).toBeNull();
  });

  it("takes the Brief out of a runner's reply and keeps it for the fork", () => {
    const { store, clock } = createTestStore();
    const { mainForkId } = seedConversation(store);
    clock.now = 2_000_000;
    const reply = store.addRunnerAnswer(mainForkId, withBrief('The answer.', 'Builds the Brief.'));
    expect(reply.content).toBe('The answer.');
    expect(store.readFork(mainForkId).messages.at(-1)!.text).toBe('The answer.');
    expect(store.forkBrief(mainForkId)).toEqual({
      text: 'Builds the Brief.',
      updatedAt: 2_000_000,
      coversMessageId: reply.id,
    });
  });

  it("takes the Brief out of the terminal's reply too", () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    const question = ask(store, explorationId, mainForkId, 'Next question');
    const reply = store.addAssistantMessage({
      shimId: 'shim-a',
      forkId: mainForkId,
      inReplyTo: question.id,
      content: withBrief('Terminal answer.', 'From the terminal.'),
    });
    expect(reply.content).toBe('Terminal answer.');
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'From the terminal.',
      coversMessageId: reply.id,
    });
  });

  it('keeps one Brief per fork, replaced by each new one and covering its reply', () => {
    const { store, clock, database } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'First'));
    ask(store, explorationId, mainForkId, 'Go on');
    clock.now = 3_000_000;
    const second = store.addRunnerAnswer(mainForkId, withBrief('Two.', 'Second'));
    expect(store.forkBrief(mainForkId)).toEqual({
      text: 'Second',
      updatedAt: 3_000_000,
      coversMessageId: second.id,
    });
    expect(database.get('SELECT count(*) AS count FROM fork_briefs')).toEqual({ count: 1 });
  });
  it('moves the cover to a reply that says the Brief still holds, and keeps the text', () => {
    const { store, clock } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'Still true'));
    ask(store, explorationId, mainForkId, 'A small question');
    clock.now = 4_000_000;
    const reply = store.addRunnerAnswer(mainForkId, 'A small answer.\n\n<brief-unchanged/>');
    expect(reply.content).toBe('A small answer.');
    expect(store.forkBrief(mainForkId)).toEqual({
      text: 'Still true',
      updatedAt: 4_000_000,
      coversMessageId: reply.id,
    });
  });

  it('ignores the unchanged marker on a fork that has no Brief', () => {
    const { store, database } = createTestStore();
    const { mainForkId } = seedConversation(store);
    const reply = store.addRunnerAnswer(mainForkId, 'An answer.\n<brief-unchanged/>');
    expect(reply.content).toBe('An answer.');
    expect(store.forkBrief(mainForkId)).toBeNull();
    expect(database.get('SELECT count(*) AS count FROM fork_briefs')).toEqual({ count: 0 });
  });

  it("never counts a parent's Brief as a child's", () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    const parentReply = store.addRunnerAnswer(mainForkId, withBrief('One.', 'The parent'));
    const child = store.forkAtAnswer(parentReply.id);
    expect(store.forkBrief(child.id)).toBeNull();
    ask(store, explorationId, child.id, 'Child question');
    store.addRunnerAnswer(child.id, withBrief('Child answer.', 'The child'));
    expect(store.forkBrief(child.id)).toMatchObject({ text: 'The child' });
    expect(store.forkBrief(mainForkId)).toMatchObject({ text: 'The parent' });
  });

  it('refuses an unknown fork', () => {
    const { store } = createTestStore();
    expect(() => store.forkBrief('fork_missing')).toThrow(StoreError);
  });
  it('asks for a Brief when the fork has none, or has moved on past it', () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    expect(store.briefRequest(mainForkId)).toBe(
      'This fork has no Brief yet: end your final reply with an updated one in a <brief> block.',
    );
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'Fresh'));
    expect(store.briefRequest(mainForkId)).toBeNull();
    for (let index = 0; index < briefStaleAfter / 2; index++) {
      if (index > 0) store.addRunnerAnswer(mainForkId, 'More.');
      ask(store, explorationId, mainForkId, `Question ${index}`);
    }
    expect(store.briefRequest(mainForkId)).toBeNull();
    store.addRunnerAnswer(mainForkId, 'More.');
    expect(store.briefRequest(mainForkId)).toBe(
      `This fork's Brief is ${briefStaleAfter} messages old: end your final reply with an updated one in a <brief> block.`,
    );
  });

  it('goes with its chat when the chat is purged', () => {
    const { store, database } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'Gone soon'));
    store.purgeExploration(explorationId);
    expect(database.get('SELECT count(*) AS count FROM fork_briefs')).toEqual({ count: 0 });
  });

  it("puts the request in the runner's next turn, and stops once a reply brings a Brief", async () => {
    const { store, runs, request } = createTestApp();
    const { explorationId, mainForkId } = seedConversation(store);
    store.submit(explorationId, mainForkId, 'Plan it');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const input = async () =>
      (
        await request(`/api/runner/forks/${mainForkId}/input`, {
          method: 'POST',
          headers: { authorization: 'Bearer test-machine-token' },
          json: { leaseId: lease.leaseId, waitMs: 0 },
        })
      ).json();
    const first = await input();
    expect(first.others).toContain('This fork has no Brief yet');
    runs.answer(mainForkId, lease.leaseId, withBrief('Planned.', 'Plans it.'));
    runs.finishTurn(mainForkId, lease.leaseId, first.messages.at(-1).id);
    store.submit(explorationId, mainForkId, 'Next');
    const next = await input();
    expect(next.messages.map((message: { text: string }) => message.text)).toEqual(['Next']);
    expect(next.others ?? '').not.toContain('Brief');
  });

  it('tells the terminal which pending forks need a Brief', () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    ask(store, explorationId, mainForkId, 'A question');
    expect(store.pendingForks(explorationId)[0]!.briefRequest).toContain('no Brief yet');
  });

  it('moves the cover with a final "[no reply]" marker to the answer posted mid-turn', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'Still true'));
    store.submit(explorationId, mainForkId, 'Quick');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const quick = runs.answer(mainForkId, lease.leaseId, 'The quick part.');
    expect(
      runs.finalAnswer(mainForkId, lease.leaseId, '[no reply]\n<brief-unchanged/>'),
    ).toBeNull();
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Still true',
      coversMessageId: quick.id,
    });
  });

  it('keeps the Brief of a final "[no reply]" with the answer posted mid-turn', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.submit(explorationId, mainForkId, 'Quick and long');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const quick = runs.answer(mainForkId, lease.leaseId, 'The quick part.');
    const count = store.readFork(mainForkId).messages.length;
    expect(
      runs.finalAnswer(mainForkId, lease.leaseId, withBrief('[no reply]', 'All answered.')),
    ).toBeNull();
    expect(store.readFork(mainForkId).messages).toHaveLength(count);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'All answered.',
      coversMessageId: quick.id,
    });
    const final = runs.finalAnswer(mainForkId, lease.leaseId, withBrief('Done.', 'Finished.'));
    expect(final).toMatchObject({ content: 'Done.' });
  });
});
