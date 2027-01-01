import { describe, expect, it } from 'vitest';
import { attachmentLivenessMs } from '../src/store/store.js';
import { createTestApp, seedConversation } from './helpers.js';

// A terminal session attached to a chat, at the end of one of its turns.
function setup() {
  const context = createTestApp({ sessionLeases: true });
  const conversation = seedConversation(context.store);
  context.store.attach({
    explorationId: conversation.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  const session = (path: string, json?: object) =>
    context.request(`/api/internal/sessions/session-a/${path}`, {
      method: json ? 'POST' : 'GET',
      ...(json ? { json } : {}),
    });
  return { ...context, ...conversation, session };
}

describe("a terminal session's turn end", () => {
  it('finds the session listening while its wait for feedback is open', async () => {
    const { hub, session, explorationId } = setup();
    void hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 60_000 });

    const listening = await (await session('listening')).json();

    expect(listening).toEqual({ attached: true, listening: true });
    hub.stop();
  });

  it('finds the session not listening once its wait timed out, though the next round may come', async () => {
    const { hub, session, explorationId } = setup();
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });

    const listening = await (await session('listening')).json();

    expect(listening).toEqual({ attached: true, listening: false });
  });

  it('finds a session that is attached to no chat not attached', async () => {
    const { store, session } = setup();
    store.detach('shim-a');

    expect(await (await session('listening')).json()).toEqual({
      attached: false,
      listening: false,
    });
  });

  it('finds a session whose heartbeats stopped not attached', async () => {
    const { clock, session } = setup();
    clock.now += attachmentLivenessMs + 1;

    expect(await (await session('listening')).json()).toEqual({
      attached: false,
      listening: false,
    });
  });

  it('shows a session that stopped listening working again once it makes a step', async () => {
    const { store, hub, session, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Start a timer');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    await session('stopped', {});

    await session('steps', { texts: [], tool: 'Running sleep 300' });

    expect(hub.status(explorationId)).toBe('working');
  });

  it("posts the turn's work to the chat's main fork as an update", async () => {
    const { store, session, mainForkId } = setup();

    const response = await session('update', { content: 'The timer is done.' });

    expect(response.status).toBe(201);
    const { messageId } = await response.json();
    expect(store.readFork(mainForkId).messages.at(-1)).toMatchObject({
      id: messageId,
      role: 'assistant',
      kind: 'update',
      text: 'The timer is done.',
    });
  });

  it('posts nothing for a session that is attached to no chat', async () => {
    const { store, session, mainForkId } = setup();
    store.detach('shim-a');

    const response = await session('update', { content: 'The timer is done.' });

    expect(await response.json()).toEqual({ messageId: null });
    expect(store.readFork(mainForkId).messages).toHaveLength(2);
  });

  it('shows a session that stopped listening as paused, though a fork waits for it, until it waits again', async () => {
    const { store, hub, session, explorationId, mainForkId } = setup();
    store.submit(explorationId, mainForkId, 'Start a timer');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });

    await session('stopped', {});
    const stopped = hub.status(explorationId);
    // Waiting again hands it the fork at once, to work on.
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });

    expect([stopped, hub.status(explorationId)]).toEqual(['paused', 'working']);
  });
});

describe("a turn end's update in the forks the turn named", () => {
  const updatesIn = (store: ReturnType<typeof setup>['store'], forkId: string) =>
    store
      .readFork(forkId)
      .messages.filter((message) => message.forkId === forkId && message.kind === 'update')
      .map((message) => message.text);

  it('goes to each named fork, with a first line, and to the main fork once', async () => {
    const { store, session, answer, mainForkId } = setup();
    const side = store.forkAtAnswer(answer.id);

    await session('update', { content: 'Pushed it.', forkIds: [side.id, mainForkId, side.id] });

    expect([updatesIn(store, mainForkId), updatesIn(store, side.id)]).toEqual([
      ['Pushed it.'],
      ['Work this session did about this fork:\n\nPushed it.'],
    ]);
  });

  it("passes over an id of no fork, and another chat's fork", async () => {
    const { store, session, mainForkId } = setup();
    const other = seedConversation(store);

    const response = await session('update', {
      content: 'Pushed it.',
      forkIds: ['fork_zzzzzzzzzz', other.mainForkId],
    });

    expect(response.status).toBe(201);
    expect([updatesIn(store, mainForkId), updatesIn(store, other.mainForkId)]).toEqual([
      ['Pushed it.'],
      [],
    ]);
  });

  it('loses no other fork’s update to a named fork that takes none', async () => {
    const { store, session, answer, mainForkId } = setup();
    const archived = store.forkAtAnswer(answer.id);
    const side = store.forkAtAnswer(answer.id);
    store.archiveFork(archived.id);

    await session('update', { content: 'Pushed it.', forkIds: [archived.id, side.id] });

    expect([updatesIn(store, mainForkId), updatesIn(store, side.id).length]).toEqual([
      ['Pushed it.'],
      1,
    ]);
  });
});
