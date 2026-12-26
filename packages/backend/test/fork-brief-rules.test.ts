import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { briefInstructionsMaxLength } from '@chat-explorer/shared/brief.js';
import { postToolUseOutput } from '@chat-explorer/mcp/hooks/post-tool-use.js';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';
import { coordinationActions, requestToolShapes } from '../src/api/request-tools.js';
import { RequestStore } from '../src/store/requests.js';
import { buildRunContext } from '../src/store/run-context.js';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

const chatRules = 'Name every open PR.';
const forkRules = 'List the PRs you review, with their state.';
const withBrief = (answer: string, brief: string) => `${answer}\n\n<brief>\n${brief}\n</brief>`;
const prompt = (store: ReturnType<typeof createTestStore>['store'], forkId: string) =>
  buildRunContext(store, forkId, { resume: true, pendingIds: new Set() }).systemPrompt;

describe("a fork's own Brief instructions", () => {
  it('are saved with the fork, trimmed, sent to the page, and removed with an empty text', async () => {
    const { request, store, events } = createTestApp();
    const { mainForkId } = seedConversation(store);
    const save = (briefInstructions: string) =>
      request(`/api/forks/${mainForkId}/brief-instructions`, {
        method: 'PATCH',
        json: { briefInstructions },
      });
    const response = await save(`  ${forkRules}  `);
    expect(response.status).toBe(200);
    expect((await response.json()).briefInstructions).toBe(forkRules);
    expect(store.fork(mainForkId).briefInstructions).toBe(forkRules);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'fork.updated',
        fork: expect.objectContaining({ id: mainForkId, briefInstructions: forkRules }),
      }),
    );
    expect((await save('x'.repeat(briefInstructionsMaxLength + 1))).status).toBe(400);
    expect((await save('')).status).toBe(200);
    expect(store.fork(mainForkId).briefInstructions).toBe('');
  });

  it("follow the chat's rules in the agent's instructions, and win over them", () => {
    const { store } = createTestStore();
    const { explorationId, mainForkId, answer } = seedConversation(store);
    const child = store.forkAtAnswer(answer.id);
    store.setForkBriefInstructions(mainForkId, forkRules);
    const own = prompt(store, mainForkId);
    expect(own).toContain(`<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`);
    expect(own).toContain("which win where they differ from the chat's rules");
    expect(own).not.toContain('<brief-rules>');

    store.setBriefInstructions(explorationId, chatRules);
    const both = prompt(store, mainForkId);
    expect(both.indexOf(`<brief-rules>\n${chatRules}`)).toBeGreaterThan(-1);
    expect(both.indexOf('<fork-brief-rules>')).toBeGreaterThan(both.indexOf('</brief-rules>'));
    // Another fork of the chat has only the chat's.
    expect(prompt(store, child.id)).toContain('<brief-rules>');
    expect(prompt(store, child.id)).not.toContain('<fork-brief-rules>');
  });

  it('go with both asks for a Brief', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.addRunnerAnswer(mainForkId, withBrief('One.', 'The Brief so far.'));
    store.setForkBriefInstructions(mainForkId, forkRules);
    expect(store.briefAskOnDemand(mainForkId)!.text).toContain(
      `<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`,
    );
    store.submit(explorationId, mainForkId, 'Next');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    runs.answer(mainForkId, lease.leaseId, 'An answer with no Brief.');
    const { briefAsk } = runs.finishTurn(mainForkId, lease.leaseId, handed);
    expect(briefAsk).toContain(`<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`);
  });

  it('go with the ask once more, after a reply to it whose Brief was over the limit', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.setForkBriefInstructions(mainForkId, forkRules);
    store.submit(explorationId, mainForkId, 'Next');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
    runs.answer(mainForkId, lease.leaseId, 'An answer with no Brief.');
    runs.finishTurn(mainForkId, lease.leaseId, handed);
    runs.finalAnswer(mainForkId, lease.leaseId, withBrief('', 'x'.repeat(3_001)), handed, {
      briefOnly: true,
    });
    const { briefAsk } = runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });
    expect(briefAsk).toMatch(/^Your Brief was 3,001 characters/);
    expect(briefAsk).toContain(`<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`);
  });

  it('reach a running engine once when they change, and their removal too', () => {
    const { store, runs } = createTestStore();
    const { explorationId, mainForkId, answer } = seedConversation(store);
    const child = store.forkAtAnswer(answer.id);
    store.submit(explorationId, mainForkId, 'A question');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.markBriefRulesSeen(mainForkId, lease.leaseId);
    expect(runs.briefRulesUpdate(mainForkId, lease.leaseId)).toBeNull();
    // Another fork's rules are not this engine's.
    store.setForkBriefInstructions(child.id, forkRules);
    expect(runs.briefRulesUpdate(mainForkId, lease.leaseId)).toBeNull();

    store.setForkBriefInstructions(mainForkId, forkRules);
    const changed = runs.briefRulesUpdate(mainForkId, lease.leaseId);
    expect(changed).toContain("The user changed the rules for this fork's Brief.");
    expect(changed).toContain(`<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`);
    expect(runs.briefRulesUpdate(mainForkId, lease.leaseId)).toBeNull();

    store.setForkBriefInstructions(mainForkId, '');
    expect(runs.briefRulesUpdate(mainForkId, lease.leaseId)).toBe(
      "The user removed the rules for this fork's Brief: write it in the usual form.",
    );
  });

  it("come with the terminal's fork that has them, and not with the batch's chat rules", async () => {
    const { store, hub } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.setBriefInstructions(explorationId, chatRules);
    store.setForkBriefInstructions(mainForkId, forkRules);
    store.submit(explorationId, mainForkId, 'A question');
    const result = await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 1000 });
    if (result.status !== 'feedback') throw new Error(result.status);
    expect(result.forks[0]!.forkBriefRules).toContain(
      `<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`,
    );
    expect(result.briefRules).toContain(chatRules);
    expect(result.briefRules).not.toContain(forkRules);
    hub.stop();
  });

  it('start empty for a new fork, and come from its card when the user approves one', () => {
    const { store } = createTestStore();
    const { mainForkId, answer } = seedConversation(store);
    expect(store.forkAtAnswer(answer.id).briefInstructions).toBe('');
    store.setForkCoordination(mainForkId, true);
    const requests = new RequestStore(store);
    const card = requests.request(mainForkId, 'fork', {
      kind: 'fork',
      forkId: 'fork_withrules',
      parentForkId: mainForkId,
      baseMessageId: answer.id,
      title: 'Review',
      brief: 'Review the PRs.',
      awareness: 'aware',
      coding: false,
      model: null,
      hosts: [],
      registries: [],
      credentials: [],
      briefInstructions: forkRules,
    });
    requests.decide(card.requestId, { decision: 'approve' });
    expect(store.fork('fork_withrules').briefInstructions).toBe(forkRules);

    const settings = requests.request(mainForkId, 'fork', {
      kind: 'fork_settings',
      forkId: 'fork_withrules',
      changes: { briefInstructions: '' },
    });
    requests.decide(settings.requestId, { decision: 'approve' });
    expect(store.fork('fork_withrules').briefInstructions).toBe('');
  });

  it('can be asked for with the request tools, within the limit, and left out when there are none', () => {
    const fork = coordinationActions.request_fork({ title: 'A', brief: 'Do A.' });
    expect(fork).not.toHaveProperty('briefInstructions');
    expect(
      coordinationActions.request_fork({
        title: 'A',
        brief: 'Do A.',
        briefInstructions: forkRules,
      }),
    ).toMatchObject({ briefInstructions: forkRules });
    expect(
      coordinationActions.request_fork_settings({ forkId: 'fork_one', briefInstructions: '' }),
    ).toEqual({ kind: 'fork_settings', forkId: 'fork_one', changes: { briefInstructions: '' } });
    const tooLong = 'x'.repeat(briefInstructionsMaxLength + 1);
    expect(
      requestToolShapes.request_fork_settings.briefInstructions.safeParse(tooLong).success,
    ).toBe(false);
  });

  it('give an existing fork none after the migration', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-migration-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) =>
      migration.includes('ALTER TABLE forks ADD COLUMN brief_instructions'),
    );
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_one', 1, 1);
      INSERT INTO forks (id, exploration_id, summary, created_at, updated_at)
        VALUES ('fork_main', 'chat_one', 'Main', 1, 1);`);
    old.close();
    const database = new Database(path);
    expect(database.all('SELECT id, brief_instructions FROM forks')).toEqual([
      { id: 'fork_main', brief_instructions: '' },
    ]);
  });
});

describe("a fork's own Brief instructions while the terminal works", () => {
  function setup() {
    const context = createTestApp({ sessionLeases: true });
    const conversation = seedConversation(context.store);
    context.store.attach({
      explorationId: conversation.explorationId,
      shimId: 'shim-a',
      sessionId: 'session-a',
      takeover: false,
    });
    const step = async (json: object) =>
      (
        await context.request('/api/internal/sessions/session-a/steps', { method: 'POST', json })
      ).json();
    return { ...context, ...conversation, step };
  }

  it('come back once after the user changes them, and their removal', async () => {
    const { store, hub, step, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Fix the build');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    expect((await step({ tool: 'Editing App.vue' })).forkBriefRules).toEqual([]);

    store.setForkBriefInstructions(mainForkId, forkRules);
    const [changed] = (await step({ tool: 'Running pnpm test' })).forkBriefRules;
    expect(changed.forkId).toBe(mainForkId);
    expect(changed.text).toContain("The user changed this fork's own rules for its Brief.");
    expect(changed.text).toContain(`<fork-brief-rules>\n${forkRules}\n</fork-brief-rules>`);
    expect((await step({ tool: 'Running pnpm build' })).forkBriefRules).toEqual([]);

    store.setForkBriefInstructions(mainForkId, '');
    expect((await step({ tool: 'Running pnpm lint' })).forkBriefRules).toEqual([
      {
        forkId: mainForkId,
        text: "The user removed this fork's own rules for its Brief: follow the chat's rules, if any, and the usual form.",
      },
    ]);
  });

  it('are forgotten with the chat when it is deleted', async () => {
    const { store, hub, step, explorationId, mainForkId } = setup();
    store.setForkBriefInstructions(mainForkId, forkRules);
    store.submit(explorationId, mainForkId, 'Fix the build');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    await step({ tool: 'Editing App.vue' });
    const handed = hub['handedForkBriefRules'];
    expect(handed.get(explorationId)?.get(mainForkId)).toBe(forkRules);
    store.deleteExploration(explorationId);
    expect(handed.has(explorationId)).toBe(false);
  });

  it("go into the hook's output with the fork they belong to", () => {
    const output = postToolUseOutput('abc', [], false, null, [
      { forkId: 'fork_one', text: 'The user changed the rules.' },
    ]);
    expect(output?.hookSpecificOutput.additionalContext).toContain(
      'exploration abc, fork fork_one: The user changed the rules.',
    );
  });
});
