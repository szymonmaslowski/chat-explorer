import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunnerClient } from '@chat-explorer/runner/client.js';
import type {
  Engine,
  EngineEvent,
  EngineRunSpec,
  HostPolicy,
  TurnAnswer,
} from '@chat-explorer/runner/engine.js';
import type { DiskGuard } from '@chat-explorer/runner/disk-guard.js';
import { Runner } from '@chat-explorer/runner/runner.js';
import type { Credential } from '@chat-explorer/runner/access-config.js';
import { MemoryGate } from '@chat-explorer/runner/memory-gate.js';
import { defaultCodingLimits } from '@chat-explorer/runner/runner-config.js';
import { createTestApp, seedConversation, testMachineToken } from './helpers.js';

interface FakeRun {
  spec: EngineRunSpec;
  sent: string[];
  emit: (event: EngineEvent) => void;
  exit: (code: number | null, error?: string) => void;
  stopped: boolean;
  exited: boolean;
  // How many earlier engines had not exited yet when this one started.
  othersRunningAtStart: number;
  allowedHosts: HostPolicy[];
}

// `exitDelayMs` keeps a stopped engine running a while, as a container takes to stop.
function fakeEngine(exitDelayMs = 0) {
  const runs: FakeRun[] = [];
  const prompts: string[] = [];
  const completionModels: (string | undefined)[] = [];
  const calls: string[] = [];
  // The entry each session's file ends with, as the engine reads it after a turn.
  const lastEntries = new Map<string, string>();
  // The answer the newest entry of a session's file is part of, at each look in turn.
  let fileAnswer = (_look: number) => 'msg_answer';
  const entryLooks: TurnAnswer[] = [];
  const copies: string[][] = [];
  let copyError: Error | null = null;
  const engine: Engine = {
    sessions: {
      lastEntryId: (_forkId, session, answer) => {
        entryLooks.push(answer);
        return answer.id === fileAnswer(entryLooks.length)
          ? (lastEntries.get(session) ?? null)
          : null;
      },
      copy: (fromForkId, toForkId, session) => {
        if (copyError) throw copyError;
        copies.push([fromForkId, toForkId, session]);
      },
    },
    ready: async () => {
      calls.push('ready');
    },
    complete: async (prompt, options) => {
      calls.push('complete');
      prompts.push(prompt);
      completionModels.push(options?.model);
      return '"Redis keys"';
    },
    start(spec) {
      calls.push('start');
      const listeners: ((event: EngineEvent) => void)[] = [];
      const exitListeners: ((result: { code: number | null; error?: string }) => void)[] = [];
      const run: FakeRun = {
        spec,
        sent: [],
        // Like an agent following its instructions, every answer ends with the fork's Brief, so
        // these tests' turns are neither reminded nor asked for one. A test that writes its own
        // Brief, or posts nothing, says so itself.
        emit: (event) => {
          const said =
            event.type === 'turn-finished' &&
            !event.failed &&
            event.answer !== '[no reply]' &&
            !event.answer.includes('<brief')
              ? { ...event, answer: `${event.answer}\n\n<brief>\nA fake Brief.\n</brief>` }
              : event;
          listeners.forEach((listener) => listener(said));
        },
        exit: (code, error) => {
          run.exited = true;
          exitListeners.forEach((listener) => listener({ code, error }));
        },
        stopped: false,
        exited: false,
        othersRunningAtStart: runs.filter((earlier) => !earlier.exited).length,
        allowedHosts: [],
      };
      runs.push(run);
      return {
        send: (text) => run.sent.push(text),
        onEvent: (listener) => listeners.push(listener),
        onExit: (listener) => exitListeners.push(listener),
        allowHosts: (network) => run.allowedHosts.push(network),
        stop: () => {
          run.stopped = true;
          setTimeout(() => run.exit(0), exitDelayMs);
        },
      };
    },
  };
  const failCopies = (error: Error) => (copyError = error);
  const fileShows = (answerAt: (look: number) => string) => (fileAnswer = answerAt);
  return {
    engine,
    runs,
    prompts,
    completionModels,
    calls,
    lastEntries,
    entryLooks,
    fileShows,
    copies,
    failCopies,
  };
}

const until = async (condition: () => boolean, timeoutMs = 3_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

interface SetupExtras {
  diskGuard?: DiskGuard;
  memoryGate?: MemoryGate;
  credentials?: Credential[];
  maxParallel?: number;
  exitDelayMs?: number;
  workspaceOf?: (fork: { forkId: string; explorationId: string }) => string;
  // Changes what the daemon answers the runner, as a daemon that misbehaves would.
  answer?: (url: string, response: Response) => Promise<Response>;
}

// Docker with memory free for one coding container: it uses most of what's free once it runs.
function memoryForOne() {
  const gigabyte = 1024 ** 3;
  const gate: MemoryGate = new MemoryGate(
    { memory: '6656m', refusal: null },
    async () => (gate.forkIds.length === 0 ? 3 * gigabyte : 0.8 * gigabyte),
    undefined,
    { recheckMs: 50, startingMs: 0 },
  );
  return gate;
}

function setup(timings = {}, coding = false, extras: SetupExtras = {}) {
  const {
    diskGuard,
    memoryGate,
    credentials = [],
    maxParallel = 2,
    exitDelayMs,
    answer,
    workspaceOf,
  } = extras;
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  // A fork with a fresh Brief, so no reminder for one is added to the turns these tests read.
  context.database.run(
    'INSERT INTO fork_briefs (fork_id, text, updated_at, covers_message_id) VALUES (?, ?, 0, ?)',
    conversation.mainForkId,
    'The seeded conversation.',
    conversation.answer.id,
  );
  const client = new RunnerClient(
    'http://127.0.0.1:4999',
    testMachineToken,
    'runner-test',
    async (url, init) => {
      const response = await context.app.request(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init.headers)), host: '127.0.0.1:4999' },
      });
      return answer ? answer(url, response) : response;
    },
  );
  const {
    engine,
    runs: engineRuns,
    prompts,
    completionModels,
    calls: engineCalls,
    lastEntries,
    entryLooks,
    fileShows,
    copies,
    failCopies,
  } = fakeEngine(exitDelayMs);
  const errors: unknown[] = [];
  const replaced: string[] = [];
  const makeRunner = () =>
    new Runner({
      client,
      engine,
      config: {
        path: '/runner/config.json',
        coding: { enabled: coding, ...defaultCodingLimits, allowedHosts: null, credentials },
        localBackend: true,
        autonomousForksPerHour: 5,
        reviewApp: null,
      },
      diskGuard,
      memoryGate,
      workspaceOf,
      toolsUrl: 'http://host.docker.internal:4999/api/tools/mcp',
      maxParallel,
      timings: {
        claimWaitMs: 50,
        inputWaitMs: 20,
        heartbeatMs: 1_000,
        sessionEntryWaitMs: 10,
        ...timings,
      },
      onError: (error) => errors.push(error),
      onReplaced: (reason) => replaced.push(reason),
    });
  const runner = makeRunner();
  const messages = () => context.store.readFork(conversation.mainForkId).messages;
  return {
    ...context,
    ...conversation,
    runner,
    makeRunner,
    engine,
    engineRuns,
    engineCalls,
    prompts,
    completionModels,
    errors,
    replaced,
    messages,
    lastEntries,
    entryLooks,
    fileShows,
    copies,
    failCopies,
  };
}

const sessionId = '11111111-2222-3333-4444-555555555555';

describe('the runner', () => {
  it('works for the daemon that started it', async () => {
    const { runner, runs, engineRuns, store, explorationId, mainForkId, replaced } = setup();
    runs.expectRunner('runner-test');
    runner.start();
    store.submit(explorationId, mainForkId, 'What about Redis?');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(replaced).toEqual([]);
    await runner.stop();
  });

  it('claims nothing once the daemon started another runner, and is told to stop', async () => {
    const { runner, runs, engineRuns, store, explorationId, mainForkId, replaced, errors } =
      setup();
    runs.expectRunner('runner-newer');
    runner.start();
    store.submit(explorationId, mainForkId, 'What about Redis?');
    await until(() => replaced.length > 0);
    expect(replaced[0]).toBe('Another runner works for this daemon now.');
    expect(engineRuns).toEqual([]);
    expect(runs.claimable().map((fork) => fork.forkId)).toEqual([mainForkId]);
    expect(errors).toEqual([]);
    await runner.stop();
  });

  it('ends its engine when another runner replaces it mid-turn', async () => {
    const { runner, runs, engineRuns, store, explorationId, mainForkId, replaced } = setup({
      heartbeatMs: 20,
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'What about Redis?');
    await until(() => engineRuns[0]?.sent.length === 1);
    runs.expectRunner('runner-newer');
    await until(() => engineRuns[0]!.stopped);
    expect(replaced.length).toBeGreaterThan(0);
    await runner.stop();
  });

  it("has a Brief written for a child of an older message before the child's first session", async () => {
    const {
      runner,
      engine,
      engineRuns,
      store,
      explorationId,
      mainForkId,
      answer,
      prompts,
      completionModels,
    } = setup();
    const complete = engine.complete;
    engine.complete = async (prompt, options) => {
      await complete(prompt, options);
      return '<brief>\nWritten by the writer.\n</brief>';
    };
    // The parent went on past the answer the child branches from, and its Brief with it.
    store.submit(explorationId, mainForkId, 'A later question');
    store.deliverQueued(explorationId);
    store.addRunnerAnswer(mainForkId, 'A later answer\n\n<brief>\nLater.\n</brief>');
    const child = store.forkAtAnswer(answer.id);
    store.submit(explorationId, child.id, 'Back to the first answer');
    runner.start();
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(completionModels).toEqual(['sonnet']);
    expect(prompts[0]).toContain("Write the fork's Brief as of the last message below");
    expect(prompts[0]).not.toContain('A later question');
    expect(engineRuns[0]!.spec.forkId).toBe(child.id);
    expect(engineRuns[0]!.sent[0]).toContain(
      '<parent-brief>\nWritten by the writer.\n</parent-brief>',
    );
    expect(engineRuns[0]!.sent[0]).not.toContain('role="assistant">\nA later answer');
    await runner.stop();
  });

  it("writes a fork's Brief the daemon asks for apart from any run, as after a split", async () => {
    const { runner, engine, runs, store, database, mainForkId, answer, completionModels } = setup();
    engine.complete = async (_prompt, options) => {
      completionModels.push(options?.model);
      return '<brief>\nWritten by the writer.\n</brief>';
    };
    database.run('DELETE FROM fork_briefs WHERE fork_id = ?', mainForkId);
    runs.queueBriefWrite(mainForkId, answer.id, null);

    runner.start();
    await until(() => store.forkBrief(mainForkId) !== null);

    expect(completionModels).toEqual(['sonnet']);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Written by the writer.',
      coversMessageId: answer.id,
    });
    await runner.stop();
  });

  it('fails the attempt rather than start a session the daemon still wants a Brief for', async () => {
    const { runner, engineRuns, database, store, explorationId, mainForkId } = setup({}, false, {
      // A daemon that asks for a Brief to be written on every context call.
      answer: async (url, response) => {
        if (!url.endsWith('/context')) return response;
        const context = await response.json();
        return Response.json({
          ...context,
          history: null,
          writeBrief: { pointId: 'message_x', prompt: 'Write it.', model: 'sonnet' },
        });
      },
    });
    store.submit(explorationId, mainForkId, 'What about Redis?');
    runner.start();
    const failedAttempts = () =>
      database.get<{ failed_attempts: number }>(
        'SELECT failed_attempts FROM fork_runs WHERE fork_id = ?',
        mainForkId,
      )?.failed_attempts ?? 0;
    await until(() => failedAttempts() >= 1);
    expect(engineRuns).toEqual([]);
    await runner.stop();
  });

  it('starts a child without a Brief when writing one failed', async () => {
    const { runner, engine, engineRuns, store, explorationId, mainForkId, answer, errors } =
      setup();
    engine.complete = async () => {
      throw new Error('The model is unreachable.');
    };
    store.submit(explorationId, mainForkId, 'A later question');
    store.deliverQueued(explorationId);
    store.addRunnerAnswer(mainForkId, 'A later answer\n\n<brief>\nLater.\n</brief>');
    const child = store.forkAtAnswer(answer.id);
    store.submit(explorationId, child.id, 'Back to the first answer');
    runner.start();
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.sent[0]).not.toContain('<parent-brief>');
    expect(engineRuns[0]!.sent[0]).toContain('Answer one with some text to quote');
    expect(errors).toEqual([new Error('The model is unreachable.')]);
    await runner.stop();
  });

  it('starts an engine with the fork history, posts its answer and its activity', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages, errors } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'What about Redis?');
    await until(() => engineRuns[0]?.sent.length === 1);
    const [run] = engineRuns;
    expect(run!.spec).toMatchObject({ forkId: mainForkId, resume: false });
    expect(run!.sent[0]).toContain('<message id=');
    expect(run!.sent[0]).toMatch(/What about Redis\?$/);

    run!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    run!.emit({ type: 'text', text: 'Let me check.' });
    run!.emit({ type: 'tool', name: 'WebSearch', summary: 'Searching the web for "redis"' });
    run!.emit({
      type: 'usage',
      model: 'claude-haiku-5-5',
      contextTokens: 5_000,
      cacheLifetimeMs: 60 * 60_000,
    });
    run!.emit({ type: 'text', text: 'Redis works.' });
    run!.emit({ type: 'turn-finished', answer: 'Redis works.', failed: false, contextWindow: 1e6 });
    await until(() => messages().at(-1)?.text === 'Redis works.');

    const snapshot = store.snapshot(explorationId);
    expect(snapshot.activities.map((activity) => [activity.kind, activity.text])).toEqual([
      ['text', 'Let me check.'],
      ['tool', 'Searching the web for "redis"'],
    ]);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(store.snapshot(explorationId).forkRuns[0]).toMatchObject({
      model: 'claude-haiku-5-5',
      contextTokens: 5_000,
    });
    await runner.stop();
    expect(errors).toEqual([]);
  });

  it('posts what a tool call returned with its step, cut to its start and end', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, errors } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Run the tests');
    await until(() => engineRuns[0]?.sent.length === 1);
    const [run] = engineRuns;
    const output = `${'a'.repeat(1_024)}${'b'.repeat(500)}${'z'.repeat(3_072)}`;

    run!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    run!.emit({ type: 'tool', name: 'Bash', summary: 'Running pnpm test', id: 'call_1' });
    // A result for a call the fork made no step of, such as its answer, is left out.
    run!.emit({ type: 'tool-result', text: 'Posted.', failed: false, toolUseId: 'call_answer' });
    run!.emit({ type: 'tool-result', text: output, failed: false, toolUseId: 'call_1' });
    const steps = () => store.snapshot(explorationId).activities;
    await until(() => Boolean(steps()[0]?.result));

    expect(steps()).toMatchObject([
      {
        text: 'Running pnpm test',
        result: `${'a'.repeat(1_024)}\n\n[… 500 characters left out …]\n\n${'z'.repeat(3_072)}`,
      },
    ]);
    await runner.stop();
    expect(errors).toEqual([]);
  });

  it('readies the engine before each container, so a stopped proxy comes back first', async () => {
    const { runner, engineRuns, engineCalls, store, explorationId, mainForkId } = setup({
      idleCloseMs: 50,
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'What about Redis?');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Yes.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => engineRuns[0]!.stopped);
    store.submit(explorationId, mainForkId, 'And Postgres?');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineCalls).toEqual(['ready', 'start', 'ready', 'start']);
    await runner.stop();
  });

  it('refuses a coding fork when its own config does not allow coding', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'failed');
    expect(store.snapshot(explorationId).forkRuns[0]!.statusDetail).toMatch(
      /Coding is turned on for this fork, but this runner does not allow it.*\/runner\/config\.json/,
    );
    expect(engineRuns).toHaveLength(0);
    await runner.stop();
  });

  it('starts a coding fork with coding on when its config allows it', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true);
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.spec).toMatchObject({ forkId: mainForkId, explorationId, coding: true });
    await runner.stop();
  });

  it('reminds about a missing Brief only before a message that starts a turn', async () => {
    const { runner, engineRuns, runs, database, store, explorationId, mainForkId } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    // An answer posted mid-turn with the answer tool, without a Brief.
    const { lease_id: leaseId } = database.get<{ lease_id: string }>(
      'SELECT lease_id FROM fork_runs WHERE fork_id = ?',
      mainForkId,
    )!;
    runs.answer(mainForkId, leaseId, 'A quick part, with no Brief.');
    store.submit(explorationId, mainForkId, 'Sent mid-turn');
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.sent[1]).toBe('Sent mid-turn');

    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    // The ask comes at once; its reply has no Brief either, so the next turn is reminded.
    await until(() => engineRuns[0]!.sent.length === 3);
    expect(engineRuns[0]!.sent[2]).toMatch(/^Reply with only this fork's Brief/);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    store.submit(explorationId, mainForkId, 'Next');
    await until(() => engineRuns[0]!.sent.length === 4);
    expect(engineRuns[0]!.sent[3]).toMatch(/^Your last reply had no Brief[\s\S]*Next$/);
    await runner.stop();
  });

  it("tells a running engine once when the chat's Brief rules change", async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    const turn = async (text: string, index: number) => {
      store.submit(explorationId, mainForkId, text);
      await until(() => engineRuns[0]?.sent.length === index + 1);
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'Done.',
        failed: false,
        contextWindow: null,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      return engineRuns[0]!.sent[index]!;
    };
    runner.start();
    expect(await turn('First', 0)).not.toContain('Brief rules');
    store.setBriefInstructions(explorationId, 'Name every open PR.');
    const changed = await turn('Second', 1);
    expect(changed).toContain("The user changed the rules for this fork's Brief.");
    expect(changed).toContain('<brief-rules>\nName every open PR.\n</brief-rules>');
    expect(await turn('Third', 2)).not.toContain("rules for this fork's Brief");
    store.setBriefInstructions(explorationId, '');
    expect(await turn('Fourth', 3)).toContain("The user removed the rules for this fork's Brief");
    expect(engineRuns).toHaveLength(1);
    await runner.stop();
  });

  it('hands a message sent mid-turn to the same engine, without the history', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Long question');
    await until(() => engineRuns[0]?.sent.length === 1);
    store.submit(explorationId, mainForkId, 'Quick one');
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.sent[1]).toBe('Quick one');
    expect(engineRuns).toHaveLength(1);

    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Both answered.',
      failed: false,
      contextWindow: null,
    });
    await until(() => messages().at(-1)?.text === 'Both answered.');
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    await runner.stop();
  });

  it('posts nothing for a turn whose answers all went out with the answer tool', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Quick');
    await until(() => engineRuns[0]?.sent.length === 1);
    const before = messages().length;
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    // The turn left the Brief behind, so the engine is asked for it at once, on the same session.
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.sent[1]).toMatch(/^Reply with only this fork's Brief/);
    expect(store.snapshot(explorationId).forkRuns[0]?.status).toBe('working');
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '<brief>\nAnswered Quick.\n</brief>',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(messages()).toHaveLength(before);
    expect(store.forkBrief(mainForkId)).toMatchObject({
      text: 'Answered Quick.',
      coversMessageId: messages().at(-1)!.id,
    });
    await runner.stop();
  });

  it('posts nothing of the reply to the Brief ask, and keeps only its Brief', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Quick');
    await until(() => engineRuns[0]?.sent.length === 1);
    const before = messages().length;
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    await until(() => engineRuns[0]!.sent.length === 2);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: "Here's the updated Brief:\n\n<brief>\nAnswered Quick.\n</brief>",
      failed: false,
      contextWindow: null,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(messages()).toHaveLength(before);
    expect(store.forkBrief(mainForkId)).toMatchObject({ text: 'Answered Quick.' });
    await runner.stop();
  });

  it('says why a Brief over the limit is asked for again, once more at most, holding messages meanwhile', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    const block = (length: number) => `<brief>\n${'x'.repeat(length)}\n</brief>`;
    const reply = (answer: string) =>
      engineRuns[0]!.emit({ type: 'turn-finished', answer, failed: false, contextWindow: null });
    const answers = () => messages().filter((message) => message.role === 'assistant').length;
    const answersBefore = answers();
    const briefBefore = store.forkBrief(mainForkId);
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    reply(`The answer.\n\n${block(3_340)}`);
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.sent[1]).toMatch(
      /^Your Brief was 3,340 characters, over the 3,000 limit: write a shorter one\.\n\nReply with only/,
    );
    store.submit(explorationId, mainForkId, 'Sent during the ask');
    // The reply to the ask is too long as well: asked once more, saying so.
    reply(block(3_100));
    await until(() => engineRuns[0]!.sent.length === 3);
    expect(engineRuns[0]!.sent[2]).toMatch(
      /^Your Brief was 3,100 characters, over the 3,000 limit/,
    );
    // Too long again: no third ask, and the held message starts the next turn.
    reply(block(3_050));
    await until(() => engineRuns[0]!.sent.length === 4);
    expect(engineRuns[0]!.sent[3]).toMatch(/Sent during the ask$/);
    expect(engineRuns[0]!.sent[3]).toContain("Your last reply's Brief was 3,340 characters");
    // Nothing of the asks' replies is kept or posted; the answer is.
    expect(store.forkBrief(mainForkId)).toEqual(briefBefore);
    expect(answers()).toBe(answersBefore + 1);
    await runner.stop();
  });

  it('asks for the Brief only once, and holds a message sent meanwhile for the next turn', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    await until(() => engineRuns[0]!.sent.length === 2);
    store.submit(explorationId, mainForkId, 'Sent during the ask');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(engineRuns[0]!.sent).toHaveLength(2);
    // The ask's reply has no Brief either: no second ask, and the held message starts a turn.
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '[no reply]',
      failed: false,
      contextWindow: null,
    });
    await until(() => engineRuns[0]!.sent.length === 3);
    expect(engineRuns[0]!.sent[2]).toMatch(/Sent during the ask$/);
    expect(messages().at(-1)?.text).toBe('Sent during the ask');
    await runner.stop();
  });

  it('starts a new container, resuming the session, once the coding switch changes', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup({}, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'One.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(messages().at(-1)?.text).toBe('One.');

    store.setForkCoding(mainForkId, true);
    store.submit(explorationId, mainForkId, 'Now build it');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[0]!.stopped).toBe(true);
    expect(engineRuns[0]!.sent).toEqual([expect.stringContaining('First')]);
    expect(engineRuns[1]!.spec).toMatchObject({ coding: true, resume: true, sessionId });
    expect(engineRuns[1]!.sent).toEqual(['Now build it']);
    await runner.stop();
  });

  it('starts the engine again on the model the fork picks, resuming the session', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.spec.model).toBe('sonnet');
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-sonnet-5-5' });
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'One.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');

    store.setForkModel(mainForkId, 'opus');
    store.submit(explorationId, mainForkId, 'Think harder');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[0]!.stopped).toBe(true);
    expect(engineRuns[1]!.spec).toMatchObject({ model: 'opus', resume: true, sessionId });
    expect(engineRuns[1]!.sent).toEqual(['Think harder']);
    await runner.stop();
  });

  it('replaces the container on request once no turn runs, resuming the session', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, runs } = setup({}, true);
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Start the dev server');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    expect(runs.requestRestart(mainForkId)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(engineRuns[0]!.stopped).toBe(false);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Up.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => engineRuns[0]!.stopped);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');

    store.submit(explorationId, mainForkId, 'Check it');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.spec).toMatchObject({ coding: true, resume: true, sessionId });
    await runner.stop();
  });

  it("starts a new container with a fork's newly picked credential", async () => {
    const credential: Credential = {
      name: 'GitHub token',
      type: 'token',
      file: '/runner/secrets/github-token',
      username: 'x-access-token',
      hosts: [{ pattern: 'api.github.com:443', private: false, hidden: false }],
      knownHosts: [],
      hidden: false,
    };
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true, {
      credentials: [credential],
    });
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Clone it');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.spec.credentials).toEqual([]);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Done.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');

    store.setForkNetwork(mainForkId, { hosts: [], registries: [], credentials: ['GitHub token'] });
    store.submit(explorationId, mainForkId, 'Now push');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[0]!.stopped).toBe(true);
    expect(engineRuns[1]!.spec.credentials).toEqual([credential]);
    expect(engineRuns[1]!.spec.network.hosts).toEqual(['api.github.com:443']);
    await runner.stop();
  });

  it("starts the fork's container read-only while a factory run holds the workspace", async () => {
    const { runner, engineRuns, store, runs, explorationId, mainForkId } = setup({}, true);
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => engineRuns[0]?.sent.length === 1);
    runs.factory.start(mainForkId, 'Add a save button');
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Started.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => engineRuns[0]!.stopped);

    store.submit(explorationId, mainForkId, 'How is it going?');
    await until(() => engineRuns[1]?.sent.length === 1);
    engineRuns[1]!.emit({
      type: 'turn-finished',
      answer: 'Building.',
      failed: false,
      contextWindow: 1e6,
    });
    runs.factory.requestStop(mainForkId, 'Enough');
    await until(() => engineRuns[1]!.stopped);
    await until(() => engineRuns[2]?.sent.length === 1);

    expect(engineRuns.map((run) => run.spec.workspaceReadOnly)).toEqual([false, true, false]);
    await runner.stop();
  });

  it("answers a factory run's end message in a new writable container when it comes during a read-only turn", async () => {
    let inputsAnswered = 0;
    const { runner, engineRuns, store, runs, explorationId, mainForkId } = setup({}, true, {
      exitDelayMs: 50,
      answer: async (url, response) => {
        if (url.endsWith('/input')) inputsAnswered += 1;
        return response;
      },
    });
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => engineRuns[0]?.sent.length === 1);
    runs.factory.start(mainForkId, 'Add a save button');
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Started.',
      failed: false,
      contextWindow: 1e6,
    });
    store.submit(explorationId, mainForkId, 'Wait until it is done');
    await until(() => engineRuns[1]?.sent.length === 1);

    runs.factory.requestStop(mainForkId, 'Enough');
    const seenAtEnd = inputsAnswered;
    // The runner has read the end message by the time it polls twice more.
    await until(() => inputsAnswered >= seenAtEnd + 2);
    engineRuns[1]!.emit({
      type: 'turn-finished',
      answer: 'Waited.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => engineRuns[2]?.sent.length === 1 || engineRuns[1]!.sent.length > 1);

    expect(engineRuns[1]!.sent).toHaveLength(1);
    expect(engineRuns[2]).toMatchObject({
      spec: { workspaceReadOnly: false },
      othersRunningAtStart: 0,
      sent: [expect.stringContaining('The factory run Stopped')],
    });
    await runner.stop();
  });

  it('gives a coding fork its allowed hosts, and follows a change without a new container', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true);
    store.setForkCoding(mainForkId, true);
    store.setForkNetwork(mainForkId, {
      hosts: ['github.com:443'],
      registries: [],
      credentials: [],
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'Clone it');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.spec.network.hosts).toEqual(['github.com:443']);

    store.setForkNetwork(mainForkId, {
      hosts: ['github.com:443'],
      registries: ['npm'],
      credentials: [],
    });
    store.submit(explorationId, mainForkId, 'Now install');
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.allowedHosts.at(-1)?.hosts).toEqual(
      expect.arrayContaining(['github.com:443', 'registry.npmjs.org:443']),
    );
    expect(engineRuns).toHaveLength(1);
    await runner.stop();
  });

  it('gives a chat fork no hosts, whatever its settings say', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true);
    store.setForkNetwork(mainForkId, {
      hosts: ['github.com:443'],
      registries: ['npm'],
      credentials: [],
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'Hello');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(engineRuns[0]!.spec.network.hosts).toEqual([]);
    await runner.stop();
  });

  it('holds a coding fork while Docker has no memory for it, and starts it once room frees', async () => {
    const gate = memoryForOne();
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true, {
      memoryGate: gate,
    });
    const other = seedConversation(store);
    store.setForkCoding(mainForkId, true);
    store.setForkCoding(other.mainForkId, true);
    const runOf = (forkId: string) =>
      store
        .snapshot(forkId === mainForkId ? explorationId : other.explorationId)
        .forkRuns.find((run) => run.forkId === forkId);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build the first');
    await until(() => engineRuns[0]?.sent.length === 1);
    store.submit(other.explorationId, other.mainForkId, 'Build the second');
    await until(() => runOf(other.mainForkId)?.status === 'waiting_memory');
    expect(runOf(other.mainForkId)?.statusDetail).toBe(
      'Docker has 0.8 GB of memory free, and a coding fork needs 2.5 GB free to start.',
    );
    expect(engineRuns).toHaveLength(1);

    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Done.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => runOf(mainForkId)?.status === 'idle');
    await runner.stop();
    await until(() => gate.forkIds.length === 0);
  });

  it('starts the waiting coding fork when the other one lets its container go', async () => {
    const gate = memoryForOne();
    const { runner, engineRuns, store, explorationId, mainForkId } = setup(
      { idleCloseMs: 100 },
      true,
      { memoryGate: gate },
    );
    const other = seedConversation(store);
    store.setForkCoding(mainForkId, true);
    store.setForkCoding(other.mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build the first');
    await until(() => engineRuns[0]?.sent.length === 1);
    store.submit(other.explorationId, other.mainForkId, 'Build the second');
    await until(() => gate.forkIds.length === 1 && engineRuns.length === 1);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Done.',
      failed: false,
      contextWindow: 1e6,
    });
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.spec.forkId).toBe(other.mainForkId);
    expect(engineRuns[1]!.sent[0]).toContain('Build the second');
    expect(gate.forkIds).toEqual([other.mainForkId]);
    await runner.stop();
  });

  it('lets the reader stop a coding fork that waits for memory, its message handled', async () => {
    const gate = memoryForOne();
    const { runner, engineRuns, store, explorationId, mainForkId, runs } = setup({}, true, {
      memoryGate: gate,
    });
    const other = seedConversation(store);
    store.setForkCoding(mainForkId, true);
    store.setForkCoding(other.mainForkId, true);
    const otherRun = () => store.snapshot(other.explorationId).forkRuns[0];
    runner.start();
    store.submit(explorationId, mainForkId, 'Build the first');
    await until(() => engineRuns[0]?.sent.length === 1);
    store.submit(other.explorationId, other.mainForkId, 'Build the second');
    await until(() => otherRun()?.status === 'waiting_memory');
    expect(runs.requestStop(other.mainForkId)).toBe(true);
    await until(() => otherRun()?.status === 'idle', 5_000);
    expect(otherRun()?.handledUpTo).toBe(store.readFork(other.mainForkId).messages.at(-1)!.id);
    expect(engineRuns).toHaveLength(1);
    await runner.stop();
  });

  it('lets the reader stop a fork while its engine is still getting ready, its message handled', async () => {
    const { runner, engine, engineRuns, store, explorationId, mainForkId, runs } = setup({}, true);
    engine.ready = () => new Promise(() => {});
    store.setForkCoding(mainForkId, true);
    const run = () => store.snapshot(explorationId).forkRuns[0];
    runner.start();
    store.submit(explorationId, mainForkId, 'Clone it');
    await until(() => run()?.status === 'working');
    expect(runs.requestStop(mainForkId)).toBe(true);
    await until(() => run()?.status === 'idle', 5_000);
    expect(run()?.handledUpTo).toBe(store.readFork(mainForkId).messages.at(-1)!.id);
    expect(engineRuns).toHaveLength(0);
    await runner.stop();
  });

  it('refuses to start a coding fork the disk guard turns down, with its reason', async () => {
    const guard: DiskGuard = {
      refusal: async () => 'Your Mac has 2.0 GB free.',
      check: async () => ({}),
      size: async () => 0,
      copyRefusal: async () => null,
    };
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, true, {
      diskGuard: guard,
    });
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'failed');
    expect(store.snapshot(explorationId).forkRuns[0]!.statusDetail).toBe(
      'Your Mac has 2.0 GB free.',
    );
    expect(engineRuns).toHaveLength(0);
    await runner.stop();
  });

  it('warns once when a coding workspace grows past its limit, and stops it past the hard one', async () => {
    let verdict: { warning?: string; stop?: string } = {};
    const guard: DiskGuard = {
      refusal: async () => null,
      check: async () => verdict,
      size: async () => 0,
      copyRefusal: async () => null,
    };
    const { runner, engineRuns, store, explorationId, mainForkId } = setup(
      { diskCheckMs: 10 },
      true,
      { diskGuard: guard },
    );
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => engineRuns[0]?.sent.length === 1);
    verdict = { warning: 'The workspace is 11.0 GB, over its 10 GB limit.' };
    const warnings = () =>
      store
        .snapshot(explorationId)
        .activities.filter((activity) => activity.text.startsWith('The workspace is'));
    await until(() => warnings().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings()).toHaveLength(1);
    verdict = { stop: 'The workspace is 16.0 GB, past 1.5 times its limit.' };
    await until(() => engineRuns[0]!.stopped);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status !== 'working');
    await runner.stop();
  });

  it("reports a coding fork's workspace size after each turn", async () => {
    const guard: DiskGuard = {
      refusal: async () => null,
      check: async () => ({}),
      size: async () => 123_456,
      copyRefusal: async () => null,
    };
    const { runner, engineRuns, store, explorationId, mainForkId, clock } = setup({}, true, {
      diskGuard: guard,
    });
    store.setForkCoding(mainForkId, true);
    runner.start();
    store.submit(explorationId, mainForkId, 'Build it');
    await until(() => engineRuns[0]?.sent.length === 1);

    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Built.',
      failed: false,
      contextWindow: 1e6,
    });

    await until(() => store.snapshot(explorationId).forkRuns[0]?.workspaceSize !== null);
    expect(store.snapshot(explorationId).forkRuns[0]!.workspaceSize).toEqual({
      bytes: 123_456,
      measuredAt: clock.now,
    });
    await runner.stop();
  });

  it("copies a coding fork's workspace into the new half of its split, then lets it go", async () => {
    const root = mkdtempSync(join(tmpdir(), 'runner-workspaces-'));
    const workspaceOf = ({ forkId }: { forkId: string }) => join(root, forkId);
    const { runner, runs, engineRuns, store, explorationId, mainForkId } = setup({}, true, {
      workspaceOf,
    });
    mkdirSync(workspaceOf({ forkId: mainForkId }));
    writeFileSync(join(workspaceOf({ forkId: mainForkId }), 'notes.txt'), 'From the fork.');
    store.setForkCoding(mainForkId, true);
    store.submit(explorationId, mainForkId, 'Second question');
    store.deliverQueued(explorationId);
    const moved = store.readFork(mainForkId).messages.at(-1)!;
    store.addRunnerAnswer(mainForkId, 'Second answer');
    const { fork } = store.splitFork(moved.id);

    runner.start();
    await until(() =>
      store
        .snapshot(explorationId)
        .forkRuns.some(
          (run) => run.forkId === fork.id && run.attempt === 1 && run.status === 'idle',
        ),
    );

    expect(readFileSync(join(workspaceOf({ forkId: fork.id }), 'notes.txt'), 'utf8')).toBe(
      'From the fork.',
    );
    expect(engineRuns).toEqual([]);
    expect(runs.holdsLease(fork.id)).toBe(false);
    await runner.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps a turn alive while its tool call sends heartbeats, past the stuck limit', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({ stuckMs: 100 });
    runner.start();
    store.submit(explorationId, mainForkId, 'Build the project');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running npm run build' });
    for (let beat = 0; beat < 8; beat++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      engineRuns[0]!.emit({ type: 'heartbeat' });
    }
    expect(engineRuns[0]!.stopped).toBe(false);
    expect(store.snapshot(explorationId).forkRuns[0]?.status).toBe('working');
    await until(() => engineRuns[0]!.stopped, 1_000);
    await runner.stop();
  });

  it('lets an idle engine go and resumes its session for the next message', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup({
      idleCloseMs: 30,
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'One.',
      failed: false,
      contextWindow: null,
    });
    await until(() => engineRuns[0]!.stopped);
    await until(() => runner.activeForks.length === 0);

    store.submit(explorationId, mainForkId, 'Second');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.spec).toMatchObject({ resume: true, sessionId });
    expect(engineRuns[1]!.sent[0]).toBe('Second');
    expect(messages().at(-2)?.text).toBe('One.');
    await runner.stop();
  });

  it('asks a live engine for a fresh Brief when the reader asks', async () => {
    const { runner, engineRuns, runs, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'One.',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    const before = messages().length;

    runs.askForBrief(mainForkId);
    await until(() => engineRuns[0]!.sent.length === 2);
    expect(engineRuns[0]!.sent[1]).toMatch(/^Reply with only this fork's Brief/);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: '<brief>\nFresh on request.\n</brief>',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.forkBrief(mainForkId)?.text === 'Fresh on request.');
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(messages()).toHaveLength(before);
    expect(store.forkBrief(mainForkId)!.coversMessageId).toBe(messages().at(-1)!.id);
    expect(engineRuns).toHaveLength(1);
    await runner.stop();
  });

  it('claims an idle fork to ask its resumed session for a fresh Brief', async () => {
    const { runner, engineRuns, runs, store, explorationId, mainForkId, messages } = setup({
      idleCloseMs: 30,
    });
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'One.',
      failed: false,
      contextWindow: null,
    });
    await until(() => runner.activeForks.length === 0);

    runs.askForBrief(mainForkId);
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.spec).toMatchObject({ resume: true, sessionId });
    expect(engineRuns[1]!.sent[0]).toMatch(/^Reply with only this fork's Brief/);
    engineRuns[1]!.emit({
      type: 'turn-finished',
      answer: '<brief-unchanged/>',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.forkBrief(mainForkId)?.coversMessageId === messages().at(-1)!.id);
    await runner.stop();
  });

  it('gives a waiting fork the slot of the fork idle longest when every slot is taken', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    const second = seedConversation(store);
    const third = seedConversation(store);
    const finish = (index: number) =>
      engineRuns[index]!.emit({
        type: 'turn-finished',
        answer: 'Done.',
        failed: false,
        contextWindow: null,
      });
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    finish(0);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    store.submit(second.explorationId, second.mainForkId, 'Second');
    await until(() => engineRuns[1]?.sent.length === 1);
    finish(1);
    await until(() => store.snapshot(second.explorationId).forkRuns[0]?.status === 'idle');

    store.submit(third.explorationId, third.mainForkId, 'Third');
    await until(() => engineRuns[2]?.sent.length === 1);
    expect(engineRuns[2]!.spec.forkId).toBe(third.mainForkId);
    expect(engineRuns[0]!.stopped).toBe(true);
    expect(engineRuns[1]!.stopped).toBe(false);
    expect(runner.activeForks.sort()).toEqual([second.mainForkId, third.mainForkId].sort());
    await runner.stop();
  });

  it('never takes the slot of a fork that is answering, and waits for it to go idle', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, false, {
      maxParallel: 1,
    });
    const other = seedConversation(store);
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    store.submit(other.explorationId, other.mainForkId, 'Second');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(engineRuns).toHaveLength(1);
    expect(engineRuns[0]!.stopped).toBe(false);

    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Done.',
      failed: false,
      contextWindow: null,
    });
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.spec.forkId).toBe(other.mainForkId);
    expect(engineRuns[0]!.stopped).toBe(true);
    await runner.stop();
  });

  it('never takes the slot of a fork that went idle and got a message since', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    const second = seedConversation(store);
    const third = seedConversation(store);
    const finish = (index: number) =>
      engineRuns[index]!.emit({
        type: 'turn-finished',
        answer: 'Done.',
        failed: false,
        contextWindow: null,
      });
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    store.submit(second.explorationId, second.mainForkId, 'Second');
    await until(() => engineRuns.length === 2 && engineRuns.every((run) => run.sent.length === 1));
    const first = engineRuns.findIndex((run) => run.spec.forkId === mainForkId);
    finish(first);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    store.submit(explorationId, mainForkId, 'More');
    await until(() => engineRuns[first]!.sent.length === 2);

    store.submit(third.explorationId, third.mainForkId, 'Third');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(engineRuns).toHaveLength(2);
    expect(engineRuns.some((run) => run.stopped)).toBe(false);
    await runner.stop();
  });

  it('gives back, before the stop ends, a fork claimed while an idle fork closed for it', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({}, false, {
      maxParallel: 1,
      exitDelayMs: 200,
    });
    const other = seedConversation(store);
    runner.start();
    store.submit(explorationId, mainForkId, 'First');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({
      type: 'turn-finished',
      answer: 'Done.',
      failed: false,
      contextWindow: null,
    });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    store.submit(other.explorationId, other.mainForkId, 'Second');
    await until(() => engineRuns[0]!.stopped);

    await runner.stop();
    expect(store.snapshot(other.explorationId).forkRuns[0]).toMatchObject({ status: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(engineRuns).toHaveLength(1);
  });

  it('fails the attempt when the engine dies mid-turn, and the fork is claimed again', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Crash please');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'tool', name: 'WebSearch', summary: 'Searching' });
    engineRuns[0]!.exit(1, 'boom');
    await until(() => engineRuns.length === 2);
    await until(() =>
      store.snapshot(explorationId).activities.every((activity) => activity.interrupted),
    );
    expect(engineRuns[1]!.sent[0]).toMatch(/Crash please$/);
    await runner.stop();
  });

  it('names a note saved without a topic', async () => {
    const { runner, store, explorationId, prompts } = setup();
    const group = store.createNoteGroup(explorationId, {});
    const note = store.createNote(explorationId, {
      groupId: group.id,
      description: 'Use Redis for the cache keys.',
    });
    runner.start();
    await until(() => store.note(note.id).topic !== null);
    expect(store.note(note.id).topic).toBe('Redis keys');
    expect(prompts[0]).toContain('Use Redis for the cache keys.');
    await runner.stop();
  });

  it('stops a turn the reader stops, and answers the next message afresh', async () => {
    const { runner, engineRuns, store, runs, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Something long');
    await until(() => engineRuns[0]?.sent.length === 1);
    expect(runs.requestStop(mainForkId)).toBe(true);
    await until(() => engineRuns[0]!.stopped);
    await until(() => runner.activeForks.length === 0);
    const activities = store.snapshot(explorationId).activities;
    expect(activities.at(-1)).toMatchObject({ kind: 'progress', text: 'Stopped' });
    expect(runs.claimable()).toEqual([]);

    store.submit(explorationId, mainForkId, 'Do this instead');
    await until(() => engineRuns[1]?.sent.length === 1);
    expect(engineRuns[1]!.sent[0]).toMatch(/Do this instead$/);
    expect(messages().at(-1)?.text).toBe('Do this instead');
    await runner.stop();
  });

  describe('a turn cut off', () => {
    const turnEnd = {
      type: 'turn-finished',
      answer: '',
      failed: false,
      contextWindow: null,
    } as const;
    const handledUpTo = (context: ReturnType<typeof setup>) =>
      context.store.snapshot(context.explorationId).forkRuns[0]?.handledUpTo;
    const userId = (context: ReturnType<typeof setup>, text: string) =>
      context.messages().find((message) => message.text === text)!.id;

    it('does not count a message sent mid-turn as handled when the first turn ends', async () => {
      const context = setup({ followUpMs: 60_000 });
      const { runner, engineRuns, store, explorationId, mainForkId } = context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Long question');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      store.submit(explorationId, mainForkId, 'Quick one');
      await until(() => engineRuns[0]!.sent.length === 2);

      engineRuns[0]!.emit({ ...turnEnd, answer: 'First.' });
      await until(() => handledUpTo(context) === userId(context, 'Long question'));
      expect(store.snapshot(explorationId).forkRuns[0]!.status).toBe('working');

      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      engineRuns[0]!.emit({ ...turnEnd, answer: 'Second.' });
      await until(() => handledUpTo(context) === userId(context, 'Quick one'));
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      await runner.stop();
    });

    it('keeps waiting for a follow-up turn that has only printed its init line', async () => {
      const context = setup({ followUpMs: 80 });
      const { runner, engineRuns, store, explorationId, mainForkId } = context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Long question');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      store.submit(explorationId, mainForkId, 'Quick one');
      await until(() => engineRuns[0]!.sent.length === 2);
      engineRuns[0]!.emit({ ...turnEnd, answer: 'First.' });
      await until(() => handledUpTo(context) === userId(context, 'Long question'));
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(handledUpTo(context)).toBe(userId(context, 'Long question'));
      expect(store.snapshot(explorationId).forkRuns[0]!.status).toBe('working');
      await runner.stop();
    });

    it('counts it as handled when no turn follows, because the first turn took it in', async () => {
      const context = setup({ followUpMs: 30 });
      const { runner, engineRuns, store, explorationId, mainForkId } = context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Long question');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      store.submit(explorationId, mainForkId, 'Quick one');
      await until(() => engineRuns[0]!.sent.length === 2);
      engineRuns[0]!.emit({ ...turnEnd, answer: 'Both.' });
      await until(() => handledUpTo(context) === userId(context, 'Quick one'));
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      await runner.stop();
    });

    it('resumes the fork on start after a stop in the middle of a follow-up turn', async () => {
      const context = setup({ followUpMs: 60_000 });
      const { runner, makeRunner, engineRuns, store, explorationId, mainForkId } = context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Long question');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      store.submit(explorationId, mainForkId, 'Quick one');
      await until(() => engineRuns[0]!.sent.length === 2);
      engineRuns[0]!.emit({ ...turnEnd, answer: 'First.' });
      await until(() => handledUpTo(context) === userId(context, 'Long question'));
      await runner.stop();
      expect(context.runs.claimable()).toHaveLength(1);

      const restarted = makeRunner();
      restarted.start();
      await until(() => engineRuns[1]?.sent.length === 1);
      expect(engineRuns[1]!.sent[0]).toContain('Your last turn was cut off');
      expect(engineRuns[1]!.sent[0]).toMatch(/Quick one$/);
      await restarted.stop();
    });

    it('resumes a turn the runner stopped in, and answers the cut-off message', async () => {
      const context = setup();
      const { runner, makeRunner, engineRuns, store, explorationId, mainForkId, messages } =
        context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Build it');
      await until(() => engineRuns[0]?.sent.length === 1);
      expect(engineRuns[0]!.sent[0]).not.toContain('cut off');
      await runner.stop();
      expect(handledUpTo(context)).toBeFalsy();

      const restarted = makeRunner();
      restarted.start();
      await until(() => engineRuns[1]?.sent.length === 1);
      expect(engineRuns[1]!.sent[0]).toContain('Your last turn was cut off');
      expect(engineRuns[1]!.sent[0]).toMatch(/Build it$/);
      engineRuns[1]!.emit({ ...turnEnd, answer: 'Built.' });
      await until(() => messages().at(-1)?.text === 'Built.');
      await until(() => handledUpTo(context) === userId(context, 'Build it'));
      await restarted.stop();
    });

    it('does not resume a turn that ended normally', async () => {
      const context = setup();
      const { runner, makeRunner, engineRuns, store, explorationId, mainForkId, messages } =
        context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Quick');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ ...turnEnd, answer: 'Done.' });
      await until(() => messages().at(-1)?.text === 'Done.');
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      await runner.stop();
      expect(context.runs.claimable()).toEqual([]);

      const restarted = makeRunner();
      restarted.start();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(engineRuns).toHaveLength(1);
      await restarted.stop();
    });

    it('stops resuming after two resumes without a finished turn', async () => {
      const context = setup();
      const { runner, engineRuns, store, explorationId, mainForkId } = context;
      runner.start();
      store.submit(explorationId, mainForkId, 'Crashes the runner');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await until(() => engineRuns[attempt]?.sent.length === 1);
        engineRuns[attempt]!.exit(1, 'cut off');
        if (attempt < 2) await until(() => engineRuns.length === attempt + 2);
      }
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'failed');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(engineRuns).toHaveLength(3);
      await runner.stop();
    });
  });

  describe("the fork's session", () => {
    const entryId = '99999999-8888-4777-8666-555555555555';
    const cutSessionId = '22222222-3333-4444-5555-666666666666';
    const runRow = (database: ReturnType<typeof setup>['database'], forkId: string) =>
      database.get<{
        session_id: string | null;
        session_copy_from: string | null;
        cut_at_entry_id: string | null;
        status: string;
        failed_attempts: number;
      }>(
        `SELECT session_id, session_copy_from, cut_at_entry_id, status, failed_attempts
         FROM fork_runs WHERE fork_id = ?`,
        forkId,
      );
    // A fork whose engine ran before, on `sessionId`.
    const giveSession = (
      database: ReturnType<typeof setup>['database'],
      explorationId: string,
      forkId: string,
    ) =>
      database.run(
        `INSERT INTO fork_runs (fork_id, exploration_id, session_id, updated_at) VALUES (?, ?, ?, 0)
         ON CONFLICT (fork_id) DO UPDATE SET session_id = excluded.session_id`,
        forkId,
        explorationId,
        sessionId,
      );

    const giveEntry = (
      database: ReturnType<typeof setup>['database'],
      messageId: string,
      session: string,
    ) =>
      database.run(
        `INSERT INTO message_session_entries (message_id, session_id, entry_id, recorded_at)
         VALUES (?, ?, ?, 0)`,
        messageId,
        session,
        entryId,
      );

    it("keeps the turn's last session entry on the answer that ended it", async () => {
      const { runner, runs, engineRuns, store, explorationId, mainForkId, messages, lastEntries } =
        setup();
      lastEntries.set(sessionId, entryId);
      runner.start();
      store.submit(explorationId, mainForkId, 'What about Redis?');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'Redis works.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      const answer = messages().at(-1)!;
      expect(answer.text).toContain('Redis works.');
      expect(runs.sessionEntry(answer.id)).toEqual({ sessionId, entryId });
      expect(runs.sessionEntry(messages().at(-2)!.id)).toBeNull();
      await runner.stop();
    });

    it.each([
      ['waits for the session file to show the turn', 'msg_answer', { sessionId, entryId }],
      ["records nothing while the session file doesn't show the turn", 'msg_earlier', null],
    ])('%s: its last answer, with all its blocks', async (_case, laterAnswer, recorded) => {
      const {
        runner,
        runs,
        engineRuns,
        store,
        explorationId,
        mainForkId,
        messages,
        lastEntries,
        entryLooks,
        fileShows,
      } = setup();
      lastEntries.set(sessionId, entryId);
      fileShows((look) => (look === 1 ? 'msg_earlier' : laterAnswer));
      runner.start();
      store.submit(explorationId, mainForkId, 'What about Redis?');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_tool_call' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'Redis works.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      expect(entryLooks[0]).toEqual({ id: 'msg_answer', parts: 2 });
      expect(runs.sessionEntry(messages().at(-1)!.id)).toEqual(recorded);
      await runner.stop();
    });

    it('keeps it on the last message the turn answered when the turn posted nothing', async () => {
      const { runner, runs, engineRuns, store, explorationId, mainForkId, messages, lastEntries } =
        setup();
      lastEntries.set(sessionId, entryId);
      runner.start();
      store.submit(explorationId, mainForkId, 'Nothing to say to this');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: '[no reply]\n\n<brief>\nStill the same.\n</brief>',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      const question = messages().at(-1)!;
      expect(question.text).toBe('Nothing to say to this');
      expect(runs.sessionEntry(question.id)).toEqual({ sessionId, entryId });
      await runner.stop();
    });

    it("records nothing for the Brief ask's turn, so a cut there leaves the ask out", async () => {
      const { runner, runs, engineRuns, store, explorationId, mainForkId, messages, lastEntries } =
        setup();
      lastEntries.set(sessionId, entryId);
      runner.start();
      store.submit(explorationId, mainForkId, 'Nothing to say to this');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      // Without a Brief the fork's Brief is out of date, so the runner asks for it at once.
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: '[no reply]',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => engineRuns[0]!.sent.length === 2);
      lastEntries.set(sessionId, cutSessionId);
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: '<brief>\nAsked for.\n</brief>',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      expect(runs.sessionEntry(messages().at(-1)!.id)).toEqual({ sessionId, entryId });
      await runner.stop();
    });

    it('records no entry for a turn the engine follows at once with the messages sent meanwhile', async () => {
      const { runner, runs, engineRuns, store, explorationId, mainForkId, messages, lastEntries } =
        setup({ followUpMs: 60_000 });
      lastEntries.set(sessionId, entryId);
      runner.start();
      store.submit(explorationId, mainForkId, 'Long question');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      store.submit(explorationId, mainForkId, 'Quick one');
      await until(() => engineRuns[0]!.sent.length === 2);
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'First.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => messages().some((message) => message.text.startsWith('First.')));
      const first = messages().find((message) => message.text.startsWith('First.'))!;

      engineRuns[0]!.emit({ type: 'tool', name: 'Bash', summary: 'Running' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'Second.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      const second = messages().find((message) => message.text.startsWith('Second.'))!;
      expect(runs.sessionEntry(first.id)).toBeNull();
      expect(runs.sessionEntry(second.id)).toEqual({ sessionId, entryId });
      await runner.stop();
    });

    it('copies the session from the other fork before it resumes it', async () => {
      const {
        runner,
        runs,
        database,
        engineRuns,
        store,
        explorationId,
        answer,
        mainForkId,
        copies,
      } = setup();
      const child = store.forkAtAnswer(answer.id);
      runs.copySessionFrom(child.id, mainForkId, sessionId);
      store.submit(explorationId, child.id, 'Carry on here');
      runner.start();
      await until(() => engineRuns[0]?.sent.length === 1);
      expect(copies).toEqual([[mainForkId, child.id, sessionId]]);
      expect(engineRuns[0]!.spec).toMatchObject({ forkId: child.id, resume: true, sessionId });
      expect(runRow(database, child.id)).toMatchObject({
        session_id: sessionId,
        session_copy_from: null,
      });
      await runner.stop();
    });

    it("waits to copy the session while the other fork's engine runs", async () => {
      const { runs, store, explorationId, answer, mainForkId } = setup();
      const child = store.forkAtAnswer(answer.id);
      store.submit(explorationId, mainForkId, 'Busy here');
      store.submit(explorationId, child.id, 'Carry on here');
      runs.copySessionFrom(child.id, mainForkId, sessionId);
      const lease = runs.claim(mainForkId, 'runner-test')!;
      expect(runs.claimable().map((fork) => fork.forkId)).toEqual([]);
      runs.release(mainForkId, lease.leaseId);
      expect(runs.claimable().map((fork) => fork.forkId)).toContain(child.id);
    });

    it("closes the other fork's idle engine once this fork waits to copy its session", async () => {
      const { runner, runs, engineRuns, store, explorationId, answer, mainForkId } = setup();
      runner.start();
      store.submit(explorationId, mainForkId, 'Busy here');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'Done here.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      const child = store.forkAtAnswer(answer.id);
      runs.copySessionFrom(child.id, mainForkId, sessionId);

      store.submit(explorationId, child.id, 'Carry on here');

      await until(() => engineRuns[1]?.sent.length === 1);
      expect(engineRuns[0]!.stopped).toBe(true);
      expect(engineRuns[1]!.spec).toMatchObject({ forkId: child.id, resume: true, sessionId });
      await runner.stop();
    });

    it('starts a new session when the session cannot be copied', async () => {
      const {
        runner,
        runs,
        database,
        engineRuns,
        store,
        explorationId,
        answer,
        mainForkId,
        failCopies,
      } = setup();
      failCopies(new Error('No such file.'));
      const child = store.forkAtAnswer(answer.id);
      runs.copySessionFrom(child.id, mainForkId, sessionId);
      store.submit(explorationId, child.id, 'Carry on here');
      runner.start();
      await until(() => engineRuns[0]?.sent.length === 1);
      expect(engineRuns[0]!.spec).toMatchObject({ forkId: child.id, resume: false });
      expect(engineRuns[0]!.spec.sessionId).not.toBe(sessionId);
      expect(engineRuns[0]!.sent[0]).toMatch(/Carry on here$/);
      expect(runRow(database, child.id)).toMatchObject({ session_copy_from: null });
      await runner.stop();
    });

    it('cuts the session where a turn ended, and goes on with the cut session', async () => {
      const {
        runner,
        makeRunner,
        runs,
        database,
        engineRuns,
        store,
        explorationId,
        mainForkId,
        messages,
        lastEntries,
      } = setup();
      lastEntries.set(sessionId, entryId);
      runner.start();
      store.submit(explorationId, mainForkId, 'First');
      await until(() => engineRuns[0]?.sent.length === 1);
      engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
      engineRuns[0]!.emit({ type: 'answer-part', answerId: 'msg_answer' });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: 'One.',
        failed: false,
        contextWindow: 1e6,
      });
      await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
      await runner.stop();

      runs.cutSessionAt(mainForkId, messages().at(-1)!.id);
      store.submit(explorationId, mainForkId, 'After the cut');
      const next = makeRunner();
      next.start();
      await until(() => engineRuns[1]?.sent.length === 1);
      expect(engineRuns[1]!.spec).toMatchObject({ resume: true, sessionId, cutAtEntryId: entryId });
      expect(engineRuns[1]!.sent).toEqual(['After the cut']);
      engineRuns[1]!.emit({ type: 'session', sessionId: cutSessionId, model: 'claude-haiku-5-5' });
      await until(() => runRow(database, mainForkId)?.session_id === cutSessionId);
      expect(runRow(database, mainForkId)).toMatchObject({ cut_at_entry_id: null });
      await next.stop();
    });

    it('starts a new session when the cut fails, without failing the fork', async () => {
      const { runner, runs, database, engineRuns, store, explorationId, mainForkId, answer } =
        setup();
      giveSession(database, explorationId, mainForkId);
      giveEntry(database, answer.id, sessionId);
      runs.cutSessionAt(mainForkId, answer.id);
      store.submit(explorationId, mainForkId, 'After the cut');
      runner.start();
      await until(() => engineRuns[0]?.sent.length === 1);
      expect(engineRuns[0]!.spec).toMatchObject({ cutAtEntryId: entryId });
      engineRuns[0]!.emit({
        type: 'turn-finished',
        answer: `No message found with message.uuid of: ${entryId}`,
        failed: true,
        contextWindow: null,
      });
      await until(() => engineRuns[1]?.sent.length === 1);
      expect(engineRuns[1]!.spec).toMatchObject({ resume: false, cutAtEntryId: null });
      expect(engineRuns[1]!.sent[0]).toMatch(/After the cut$/);
      expect(runRow(database, mainForkId)).toMatchObject({
        status: 'working',
        cut_at_entry_id: null,
      });
      await runner.stop();
    });

    it.each([
      ['an error', 'No conversation found with session ID'],
      ['an error longer than a report holds', 'x'.repeat(5_000)],
    ])(
      'starts a new session when the engine exits with %s before the cut session starts',
      async (_case, error) => {
        const { runner, runs, database, engineRuns, store, explorationId, mainForkId, answer } =
          setup();
        giveSession(database, explorationId, mainForkId);
        giveEntry(database, answer.id, sessionId);
        runs.cutSessionAt(mainForkId, answer.id);
        store.submit(explorationId, mainForkId, 'After the cut');
        runner.start();
        await until(() => engineRuns[0]?.sent.length === 1);
        expect(engineRuns[0]!.spec).toMatchObject({ cutAtEntryId: entryId });
        engineRuns[0]!.exit(1, error);
        await until(() => engineRuns[1]?.sent.length === 1);
        expect(engineRuns[1]!.spec).toMatchObject({ resume: false, cutAtEntryId: null });
        expect(engineRuns[1]!.sent[0]).toMatch(/After the cut$/);
        expect(runRow(database, mainForkId)).toMatchObject({
          status: 'working',
          failed_attempts: 0,
          cut_at_entry_id: null,
        });
        await runner.stop();
      },
    );

    it("refuses a cut while the fork's engine runs", () => {
      const { runs, database, store, explorationId, mainForkId, answer } = setup();
      giveSession(database, explorationId, mainForkId);
      giveEntry(database, answer.id, sessionId);
      store.submit(explorationId, mainForkId, 'Busy');
      runs.claim(mainForkId, 'runner-test');
      expect(() => runs.cutSessionAt(mainForkId, answer.id)).toThrow('close it before the cut');
    });

    it("cuts only where a turn of the fork's current session ended", () => {
      const { runs, database, store, explorationId, mainForkId, answer, question } = setup();
      giveSession(database, explorationId, mainForkId);
      expect(() => runs.cutSessionAt(mainForkId, answer.id)).toThrow(
        "No turn of the fork's engine ended at that message.",
      );
      giveEntry(database, answer.id, cutSessionId);
      expect(() => runs.cutSessionAt(mainForkId, answer.id)).toThrow('an earlier session');
      const child = store.forkAtAnswer(answer.id);
      expect(() => runs.cutSessionAt(child.id, answer.id)).toThrow('is not a message of this fork');
      giveEntry(database, question.id, sessionId);
      runs.cutSessionAt(mainForkId, question.id);
      expect(runRow(database, mainForkId)).toMatchObject({ cut_at_entry_id: entryId });
    });

    it('copies a session only from another fork of the same chat', () => {
      const { runs, store, mainForkId, answer } = setup();
      const child = store.forkAtAnswer(answer.id);
      const otherChat = store.createExploration({ title: 'Elsewhere' });
      const message = 'A session is copied only from another fork of the same chat.';
      expect(() => runs.copySessionFrom(child.id, child.id, sessionId)).toThrow(message);
      expect(() => runs.copySessionFrom(child.id, 'fork_missing00', sessionId)).toThrow(message);
      expect(() => runs.copySessionFrom(child.id, otherChat.mainFork.id, sessionId)).toThrow(
        message,
      );
      runs.copySessionFrom(child.id, mainForkId, sessionId);
    });

    it("refuses a copy while the fork's own engine runs", () => {
      const { runs, store, explorationId, mainForkId, answer } = setup();
      const child = store.forkAtAnswer(answer.id);
      store.submit(explorationId, child.id, 'Busy');
      runs.claim(child.id, 'runner-test');
      expect(() => runs.copySessionFrom(child.id, mainForkId, sessionId)).toThrow(
        'close it before the copy',
      );
    });

    it('drops a cut of the session a copy replaces', () => {
      const { runs, database, store, explorationId, mainForkId, answer } = setup();
      const child = store.forkAtAnswer(answer.id);
      giveSession(database, explorationId, mainForkId);
      giveEntry(database, answer.id, sessionId);
      runs.cutSessionAt(mainForkId, answer.id);
      runs.copySessionFrom(mainForkId, child.id, cutSessionId);
      expect(runRow(database, mainForkId)).toMatchObject({
        session_id: cutSessionId,
        session_copy_from: child.id,
        cut_at_entry_id: null,
      });
    });
  });
});

describe("a runner fork's background tasks", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const finished = (answer: string) =>
    ({ type: 'turn-finished', answer, failed: false, contextWindow: null }) as const;

  it('keep an idle engine from being let go until the last one ends', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({ idleCloseMs: 50 });
    runner.start();
    store.submit(explorationId, mainForkId, 'Watch the tests');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'task-started', taskId: 'b1', command: 'pnpm test --watch' });
    engineRuns[0]!.emit(finished('Watching them.'));

    await sleep(200);
    const keptWhileRunning = !engineRuns[0]!.stopped;
    engineRuns[0]!.emit({ type: 'task-ended', taskId: 'b1' });

    expect(keptWhileRunning).toBe(true);
    await until(() => engineRuns[0]!.stopped);
    await runner.stop();
  });

  it('keep a silent turn from being failed as stuck until the last one ends', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup({ stuckMs: 100 });
    runner.start();
    store.submit(explorationId, mainForkId, 'Wait for the build');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'task-started', taskId: 'b1', command: 'pnpm build' });

    await sleep(300);
    const statusWhileRunning = store.snapshot(explorationId).forkRuns[0]?.status;
    engineRuns[0]!.emit({ type: 'task-ended', taskId: 'b1' });

    expect([statusWhileRunning, engineRuns[0]!.stopped]).toEqual(['working', false]);
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'failed');
    await runner.stop();
  });

  it('go to the daemon as they change, and show on the fork’s run', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Watch the tests');
    await until(() => engineRuns[0]?.sent.length === 1);

    engineRuns[0]!.emit({ type: 'task-started', taskId: 'b1', command: 'pnpm test --watch' });
    await until(() => store.snapshot(explorationId).forkRuns[0]!.backgroundTasks.length === 1);
    const running = store.snapshot(explorationId).forkRuns[0]!.backgroundTasks;
    engineRuns[0]!.emit({ type: 'tasks-changed', tasks: [] });
    await until(() => store.snapshot(explorationId).forkRuns[0]!.backgroundTasks.length === 0);

    expect(running).toEqual([
      { id: 'b1', command: 'pnpm test --watch', startedAt: expect.any(Number) },
    ]);
    await runner.stop();
  });

  it('end in a turn the engine starts by itself, which posts what it says', async () => {
    const { runner, engineRuns, store, explorationId, mainForkId, messages } = setup();
    runner.start();
    store.submit(explorationId, mainForkId, 'Run the tests in the background');
    await until(() => engineRuns[0]?.sent.length === 1);
    engineRuns[0]!.emit({ type: 'task-started', taskId: 'b1', command: 'pnpm test' });
    engineRuns[0]!.emit(finished('Started them.'));
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');

    engineRuns[0]!.emit({ type: 'task-ended', taskId: 'b1' });
    engineRuns[0]!.emit({ type: 'session', sessionId, model: 'claude-haiku-5-5' });
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'working');
    engineRuns[0]!.emit(finished('The tests passed.'));

    await until(() => messages().at(-1)?.text === 'The tests passed.');
    await until(() => store.snapshot(explorationId).forkRuns[0]?.status === 'idle');
    expect(messages().at(-2)?.text).toBe('Started them.');
    await runner.stop();
  });
});
