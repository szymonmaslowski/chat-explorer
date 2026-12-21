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

  it('are removed through the API, and leave the instructions', async () => {
    const { request, store, events } = createTestApp();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setBriefInstructions(explorationId, rules);
    events.length = 0;
    const response = await request(`/api/explorations/${explorationId}`, {
      method: 'PATCH',
      json: { briefInstructions: '' },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).briefInstructions).toBe('');
    expect(store.snapshot(explorationId).exploration.briefInstructions).toBe('');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'exploration.updated',
        exploration: expect.objectContaining({ briefInstructions: '' }),
      }),
    );
    const { systemPrompt } = buildRunContext(store, mainForkId, {
      resume: true,
      pendingIds: new Set(),
    });
    expect(systemPrompt).not.toContain('<brief-rules>');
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

  it('go with the ask, with the current Brief, but not with every reminder', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setBriefInstructions(explorationId, rules);
    expect(store.briefReminder(mainForkId)).not.toContain(rules);

    store.addRunnerAnswer(mainForkId, withBrief('One.', 'The Brief so far.'));
    store.submit(explorationId, mainForkId, 'Next');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    runs.answer(mainForkId, lease.leaseId, 'An answer with no Brief.');
    const { briefAsk } = runs.finishTurn(mainForkId, lease.leaseId, handed);
    expect(briefAsk).toContain('<current-brief>\nThe Brief so far.\n</current-brief>');
    expect(briefAsk).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);
  });

  it('go with the ask for a fresh Brief, with the current Brief', () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'The Brief so far.'));
    store.setBriefInstructions(explorationId, rules);
    const ask = store.briefAskOnDemand(mainForkId)!.text;
    expect(ask).toContain('<current-brief>\nThe Brief so far.\n</current-brief>');
    expect(ask).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);
  });

  it('come once with each batch the terminal answers, not with every fork in it', async () => {
    const { store, hub } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    const wait = () => hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 });
    store.submit(explorationId, mainForkId, 'A question');
    expect(await wait()).toMatchObject({ status: 'feedback', briefRules: null });
    store.setBriefInstructions(explorationId, rules);
    store.submit(explorationId, mainForkId, 'Another question');
    const result = await wait();
    if (result.status !== 'feedback') throw new Error(result.status);
    expect(result.briefRules).toContain(`<brief-rules>\n${rules}\n</brief-rules>`);
    expect(JSON.stringify(result.forks)).not.toContain(rules);
    hub.stop();
  });
});
