import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/api/app.js';
import { Database } from '../src/db/database.js';
import type { DictationAvailability } from '../src/dictation/availability.js';
import { Transcriber } from '../src/dictation/transcriber.js';
import type { WhisperRun } from '../src/dictation/whisper.js';
import { FileStorage } from '../src/files/file-storage.js';
import type { SpeechEngine, SpeechEngineName } from '../src/speech/engines.js';
import { Speaker } from '../src/speech/speaker.js';
import { SpeechCache } from '../src/speech/speech-cache.js';
import { chooseVoice, type SpeechInspection } from '../src/speech/voices.js';
import type { ExplorationEvent } from '@chat-explorer/shared/types.js';
import { EventBus } from '../src/store/event-bus.js';
import { FeedbackHub } from '../src/store/feedback-hub.js';
import { RunStore } from '../src/store/runs.js';
import { ChatStore } from '../src/store/store.js';

export const testPort = 4999;

// A port the system just gave out, so free now. A port picked at random may be the local end of
// another program's connection, such as a test running beside this one, and listening there fails.
export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

export const testMachineToken = 'test-machine-token';

export function createTestStore() {
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const database = new Database(':memory:');
  const bus = new EventBus();
  const events: ExplorationEvent[] = [];
  bus.subscribe((_explorationId, event) => events.push(event));
  const store = new ChatStore(database, bus, now);
  const hub = new FeedbackHub(store, bus, now);
  const runs = new RunStore(database, bus, store, now);
  return { clock, database, bus, store, hub, runs, events };
}

export interface FakeWhisperCall {
  whisperPath: string;
  args: string[];
  signal: AbortSignal;
  audio: Buffer;
  finish: (run: Partial<WhisperRun>) => void;
}

export function createTestTranscriber(options: { timeoutMs?: number } = {}) {
  const calls: FakeWhisperCall[] = [];
  const availability: { current: DictationAvailability } = {
    current: { available: true, whisperPath: '/bin/whisper-cli', modelPath: '/models/test.bin' },
  };
  const transcriber = new Transcriber({
    language: 'auto',
    checkAvailability: () => availability.current,
    timeoutMs: options.timeoutMs,
    run: (whisperPath, args, signal) =>
      new Promise((resolve, reject) => {
        const audioPath = args[args.indexOf('-f') + 1]!;
        signal.addEventListener('abort', () => reject(signal.reason));
        calls.push({
          whisperPath,
          args,
          signal,
          audio: readFileSync(audioPath),
          finish: (run) => resolve({ code: 0, stdout: '', stderr: '', ...run }),
        });
      }),
  });
  return { transcriber, calls, availability };
}

export interface FakeSpeechCall {
  text: string;
  voice: string;
}

// Speaks like `say` (a Mac voice chosen for the language) or like Chatterbox (any language in
// `languages`, rendered ahead). A held engine finishes each call only when `finishNext` runs.
export function createFakeEngine(
  name: SpeechEngineName,
  options: { languages?: string[]; held?: boolean } = {},
) {
  const spoken: FakeSpeechCall[] = [];
  const unfinished: (() => void)[] = [];
  const engine: SpeechEngine = {
    name,
    contentType: name === 'say' ? 'audio/mp4' : 'audio/mpeg',
    rendersAhead: name === 'chatterbox',
    timeoutMs: 1_000,
    available: () => true,
    voiceFor: (inspection) =>
      name === 'say'
        ? (chooseVoice(inspection).identifier ?? '')
        : inspection.language && options.languages?.includes(inspection.language)
          ? inspection.language
          : null,
    synthesize: (text, voice) =>
      new Promise((resolve) => {
        spoken.push({ text, voice });
        const finish = () => resolve(new TextEncoder().encode(`${name}:${text}`));
        if (options.held) unfinished.push(finish);
        else finish();
      }),
  };
  const finishNext = () => unfinished.shift()?.();
  return { engine, spoken, finishNext };
}

// Engines in order of preference; `spoken` records the last one, `say` unless given others.
export function createTestSpeaker(
  inspection: SpeechInspection = {
    language: 'en',
    voices: [{ identifier: 'com.apple.voice.compact.en-GB.Daniel', language: 'en-GB', quality: 1 }],
    preferredVoice: null,
  },
  fakeEngines = [createFakeEngine('say')],
) {
  const inspected: string[] = [];
  const speaker = new Speaker({
    engines: fakeEngines.map(({ engine }) => engine),
    inspect: async (text) => {
      inspected.push(text);
      return inspection;
    },
    cache: new SpeechCache(mkdtempSync(join(tmpdir(), 'chat-explorer-speech-cache-')), 1_000_000),
  });
  return { speaker, inspected, spoken: fakeEngines.at(-1)!.spoken };
}

// With `sessionLeases`, an attached session claims its chat's forks, as with the runner in use.
// `port` is for a test that serves the app for real, which the daemon's host check has to match.
export function createTestApp(
  options: { publicUrl?: string; sessionLeases?: boolean; port?: number } = {},
) {
  const port = options.port ?? testPort;
  const context = createTestStore();
  const hub = options.sessionLeases
    ? new FeedbackHub(context.store, context.bus, () => context.clock.now, context.runs)
    : context.hub;
  const { transcriber, calls: whisperCalls } = createTestTranscriber();
  const { speaker, inspected, spoken } = createTestSpeaker();
  const fileStorage = new FileStorage(
    context.store,
    mkdtempSync(join(tmpdir(), 'chat-explorer-files-')),
    () => context.clock.now,
  );
  const app = createApp({
    store: context.store,
    hub,
    bus: context.bus,
    runs: context.runs,
    machineToken: testMachineToken,
    transcriber,
    speaker,
    fileStorage,
    defaultModel: 'sonnet',
    port,
    publicUrl: options.publicUrl ?? null,
    version: '0.0.0-test',
    uiDirectory: null,
    onShutdown: () => {},
  });
  const request = (path: string, init: RequestInit & { json?: object } = {}) => {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (!headers.has('host')) headers.set('host', `127.0.0.1:${port}`);
    if (json) headers.set('content-type', 'application/json');
    return app.request(`http://127.0.0.1:${port}${path}`, {
      ...rest,
      headers,
      body: json ? JSON.stringify(json) : rest.body,
    });
  };
  return { ...context, hub, app, request, whisperCalls, inspected, spoken, fileStorage };
}

export function seedConversation(store: ChatStore) {
  const { exploration, mainFork } = store.createExploration({
    title: 'Test',
    messages: [
      { role: 'user', content: 'Question one' },
      { role: 'assistant', content: 'Answer one with some text to quote' },
    ],
  });
  const [question, answer] = store.readFork(mainFork.id).messages;
  return {
    explorationId: exploration.id,
    mainForkId: mainFork.id,
    question: question!,
    answer: answer!,
  };
}

export function draft(
  store: ChatStore,
  explorationId: string,
  input: { messageId: string; viewForkId: string; body: string; type?: 'inline' | 'fork' },
) {
  return store.createComment(explorationId, {
    quote: 'some text',
    startOffset: 16,
    endOffset: 25,
    ...input,
  });
}

export const testSessionId = '11111111-2222-3333-4444-555555555555';

// A turn the runner answers: the fork is claimed, its engine runs on `testSessionId`, answers with
// a Brief and ends the turn where the session stood, as `entry-<answer id>`. The engine then lets
// the fork go, or with `idle`, idles with its lease, as a container does until it closes.
export function answerWithRunner(
  { store, runs }: Pick<ReturnType<typeof createTestStore>, 'store' | 'runs'>,
  forkId: string,
  question: string,
  options: { idle?: boolean } = {},
) {
  store.submit(store.forkExplorationId(forkId), forkId, question);
  const lease = runs.claim(forkId, 'runner-test')!;
  const [pending] = runs.pendingInput(forkId, lease.leaseId);
  runs.recordSession(forkId, lease.leaseId, testSessionId);
  runs.startTurn(forkId, lease.leaseId);
  runs.recordUsage(forkId, lease.leaseId, {
    model: 'sonnet',
    contextTokens: 1_000,
    contextWindow: null,
    cacheLifetimeMs: null,
  });
  const answer = runs.finalAnswer(
    forkId,
    lease.leaseId,
    `${question} answered\n\n<brief>\nAfter ${question}.\n</brief>`,
    pending!.id,
  )!;
  runs.finishTurn(forkId, lease.leaseId, pending!.id, {
    sessionEntry: { sessionId: testSessionId, entryId: `entry-${answer.id}` },
  });
  if (!options.idle) runs.release(forkId, lease.leaseId);
  return { leaseId: lease.leaseId, questionId: pending!.id, answerId: answer.id };
}
