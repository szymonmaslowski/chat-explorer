import { describe, expect, it } from 'vitest';
import { briefInstructionsMaxLength } from '@chat-explorer/shared/brief.js';
import { buildRunContext } from '../src/store/run-context.js';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

const rules = 'Start with the goal. Name every open PR.';
const withBrief = (answer: string, brief: string) => `${answer}\n\n<brief>\n${brief}\n</brief>`;

describe("the user's Brief instructions", () => {
  it('are saved with the chat, trimmed, and sent to the page', async () => {
    const { request, store, events } = createTestApp();
    const { explorationId } = seedConversation(store);
    const response = await request(`/api/explorations/${explorationId}`, {
      method: 'PATCH',
      json: { briefInstructions: `  ${rules}  ` },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).briefInstructions).toBe(rules);
    expect(store.snapshot(explorationId).exploration.briefInstructions).toBe(rules);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'exploration.updated',
        exploration: expect.objectContaining({ briefInstructions: rules }),
      }),
    );
    const tooLong = await request(`/api/explorations/${explorationId}`, {
      method: 'PATCH',
      json: { briefInstructions: 'x'.repeat(briefInstructionsMaxLength + 1) },
    });
    expect(tooLong.status).toBe(400);
  });

  it("go into the agent's instructions only when the chat has some", () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    const prompt = () =>
      buildRunContext(store, mainForkId, { resume: true, pendingIds: new Set() }).systemPrompt;
    expect(prompt()).not.toContain('<brief-rules>');
    store.setBriefInstructions(explorationId, rules);
    expect(prompt()).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);
  });

  it('go with the ask, with the current Brief, and with the reminder', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setBriefInstructions(explorationId, rules);
    expect(store.briefReminder(mainForkId)).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);

    store.addRunnerAnswer(mainForkId, withBrief('One.', 'The Brief so far.'));
    store.submit(explorationId, mainForkId, 'Next');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    runs.answer(mainForkId, lease.leaseId, 'An answer with no Brief.');
    const { briefAsk } = runs.finishTurn(mainForkId, lease.leaseId, handed);
    expect(briefAsk).toContain('<current-brief>\nThe Brief so far.\n</current-brief>');
    expect(briefAsk).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);
  });

  it('come with each fork the terminal answers', () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.submit(explorationId, mainForkId, 'A question');
    store.deliverQueued(explorationId);
    expect(store.pendingForks(explorationId)[0]!.briefRules).toBeNull();
    store.setBriefInstructions(explorationId, rules);
    expect(store.pendingForks(explorationId)[0]!.briefRules).toContain(rules);
  });
});
