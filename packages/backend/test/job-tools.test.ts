import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { createToolsApp } from '../src/api/tools-app.js';
import { RequestStore } from '../src/store/requests.js';
import { createTestApp, seedConversation } from './helpers.js';

const testToolsPort = 5000;

async function setup() {
  const context = createTestApp();
  const conversation = seedConversation(context.store);
  const { store, runs } = context;
  const tools = createToolsApp({ store, runs, toolsPort: testToolsPort });
  store.submit(conversation.explorationId, conversation.mainForkId, 'Note this down');
  const lease = runs.claim(conversation.mainForkId, 'runner-a')!;
  const [question] = runs.pendingInput(conversation.mainForkId, lease.leaseId);
  const connect = async (token: string) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    // As a coding container reaches them: on the tools listener, not the main port.
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://host.docker.internal:${testToolsPort}/api/tools/mcp`),
      {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (url, init) =>
          tools.request(String(url), {
            ...init,
            headers: {
              ...Object.fromEntries(new Headers(init?.headers)),
              host: `host.docker.internal:${testToolsPort}`,
            },
          }),
      },
    );
    await client.connect(transport);
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return {
      isError: result.isError === true,
      value: result.isError ? content!.text : JSON.parse(content!.text),
    };
  };
  return { ...context, ...conversation, lease, question: question!, connect, call };
}

describe('job tools', () => {
  it('sets the topic of an untitled note with no card, and refuses a note with one', async () => {
    const { connect, call, lease, store, explorationId } = await setup();
    const group = store.createNoteGroup(explorationId, {});
    const untitled = store.createNote(explorationId, { groupId: group.id, description: 'Bread' });
    const client = await connect(lease.toolsToken);
    const set = await call(client, 'set_note_topic', { noteId: untitled.id, topic: 'Bread' });
    expect(set.value.topic).toBe('Bread');
    const again = await call(client, 'set_note_topic', { noteId: untitled.id, topic: 'Rye' });
    expect(again).toMatchObject({ isError: true });
    expect(again.value).toMatch(/already has a topic/);
    expect(store.note(untitled.id).topic).toBe('Bread');
    expect(store.snapshot(explorationId).requests).toEqual([]);
    const other = seedConversation(store);
    const foreignGroup = store.createNoteGroup(other.explorationId, {});
    const foreign = store.createNote(other.explorationId, {
      groupId: foreignGroup.id,
      description: 'x',
    });
    expect((await call(client, 'set_note_topic', { noteId: foreign.id, topic: 'X' })).isError).toBe(
      true,
    );
  });

  it('refuses a part while the fork is asked for its Brief', async () => {
    const { connect, call, lease, runs, store, mainForkId, question } = await setup();
    const client = await connect(lease.toolsToken);
    await call(client, 'add_part', { text: 'An answer with no Brief.' });
    const { briefAsk } = runs.finishTurn(mainForkId, lease.leaseId, question.id);
    expect(briefAsk).not.toBeNull();
    const count = store.readFork(mainForkId).messages.length;

    const during = await call(client, 'add_part', { text: "Here's the Brief, posted." });
    expect(during).toMatchObject({ isError: true });
    expect(during.value).toMatch(/being asked for its Brief/);
    expect(store.readFork(mainForkId).messages).toHaveLength(count);

    // The ask's own turn ends, and the tool posts again.
    runs.finishTurn(mainForkId, lease.leaseId, question.id, { askedBrief: true });
    expect((await call(client, 'add_part', { text: 'Posted again.' })).isError).toBe(false);
  });

  it('refuses a part that replies to an unknown id as a tool error naming it', async () => {
    const { connect, call, lease } = await setup();
    const client = await connect(lease.toolsToken);

    const refused = await call(client, 'add_part', { refs: ['zzzzzzzzzz'], text: 'Here.' });

    expect(refused).toMatchObject({
      isError: true,
      value: expect.stringContaining('No comment or message zzzzzzzzzz in this chat'),
    });
  });

  it('offers no set_brief tool: the Brief comes in a reply', async () => {
    const { connect, lease } = await setup();
    const client = await connect(lease.toolsToken);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).not.toContain('set_brief');
  });

  it('answers right away, names the fork and adds notes linked to the asking message', async () => {
    const { connect, call, lease, store, explorationId, mainForkId, question } = await setup();
    const client = await connect(lease.toolsToken);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toEqual(
      expect.arrayContaining([
        'add_part',
        'set_fork_summary',
        'list_forks',
        'read_fork',
        'add_notes',
        'list_notes',
        'read_notes',
        'search_notes',
      ]),
    );

    await call(client, 'add_part', { text: 'Noted, more soon.' });
    await call(client, 'set_fork_summary', { summary: 'Caching notes' });
    // Notes wait for the user's approval, in one card; the group's id is known at once.
    const group = await call(client, 'add_note_group', { name: 'Facts' });
    expect(group.value).toMatchObject({ status: 'waiting for approval' });
    const notes = await call(client, 'add_notes', {
      groupId: group.value.groupId,
      notes: [{ topic: 'Redis' }],
      sourceMessageId: question.id,
    });
    expect(notes.value.requestId).toBe(group.value.requestId);
    expect(store.snapshot(explorationId).notes).toHaveLength(0);
    new RequestStore(store).decide(group.value.requestId, { decision: 'approve' });

    const snapshot = store.snapshot(explorationId);
    expect(snapshot.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Noted, more soon.',
    });
    expect(snapshot.forks.find((fork) => fork.id === mainForkId)!.summary).toBe('Caching notes');
    expect(snapshot.notes[0]).toMatchObject({ topic: 'Redis', sourceMessageId: question.id });
  });

  it("uses the main fork's summary as the title only while the chat has none", async () => {
    const { connect, call, lease, store, explorationId } = await setup();
    const client = await connect(lease.toolsToken);
    store.updateExploration({ explorationId, title: '' });
    expect(store.snapshot(explorationId).exploration.title).toBe('');
    await call(client, 'set_fork_summary', { summary: 'Caching notes' });
    expect(store.snapshot(explorationId).exploration.title).toBe('Caching notes');
    await call(client, 'set_fork_summary', { summary: 'Something else' });
    expect(store.snapshot(explorationId).exploration.title).toBe('Caching notes');
  });

  it('sets the title and summary with set_chat_summary', async () => {
    const { connect, call, lease, store, explorationId } = await setup();
    const client = await connect(lease.toolsToken);
    await call(client, 'set_chat_summary', { title: 'Caching', summary: 'How to cache.' });
    expect(store.snapshot(explorationId).exploration).toMatchObject({
      title: 'Caching',
      summary: 'How to cache.',
    });
  });

  it('files notes under a category, renames it and lists it', async () => {
    const { connect, call, lease, store, explorationId, mainForkId } = await setup();
    // With notes autonomous they run at once, and the result has what the store answered.
    store.setForkAutonomous(mainForkId, ['notes']);
    const client = await connect(lease.toolsToken);
    const group = await call(client, 'add_note_group', { name: 'Shopping' });
    expect(group.value.status).toBe('done');
    await call(client, 'add_notes', {
      groupId: group.value.resultId,
      notes: [{ topic: 'Milk', category: 'Dairy' }, { topic: 'Salt' }],
    });
    const [milk] = store.snapshot(explorationId).notes.filter((note) => note.topic === 'Milk');
    expect(milk!.category).toBe('Dairy');
    expect(
      (
        await call(client, 'rename_note_category', {
          groupId: group.value.resultId,
          from: 'Dairy',
          to: 'Nabiał',
        })
      ).value.result.noteIds,
    ).toEqual([milk!.id]);
    expect(
      (await call(client, 'update_note', { noteId: milk!.id, category: 'Dairy' })).value.result
        .category,
    ).toBe('Dairy');
    const listed = await call(client, 'list_notes', {});
    expect(
      listed.value.groups[0].notes.map((note: { category: string | null }) => note.category),
    ).toEqual(['Dairy', null]);
    const missing = await call(client, 'rename_note_category', {
      groupId: group.value.resultId,
      from: 'Bread',
      to: 'Bakery',
    });
    expect(missing.value.status).toBe('failed');
  });

  it('reads and arranges the board of the job chat, and only that chat', async () => {
    const { connect, call, lease, store, explorationId, mainForkId } = await setup();
    store.setForkAutonomous(mainForkId, ['board']);
    const client = await connect(lease.toolsToken);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['list_board', 'arrange_board']),
    );
    await call(client, 'arrange_board', { action: 'add_column', name: 'system' });
    const renamed = await call(client, 'arrange_board', {
      action: 'rename_column',
      column: 'system',
      name: 'platform',
    });
    expect(renamed.value.result.columns.map((column: { name: string }) => column.name)).toEqual([
      'platform',
    ]);
    expect((await call(client, 'list_board')).value).toEqual({
      columns: [expect.objectContaining({ name: 'platform', forks: [] })],
      ungrouped: [],
    });
    expect(store.snapshot(explorationId).exploration.boardColumns).toHaveLength(1);

    // The main fork is not on the board, and a fork of another chat looks like none at all.
    const mainFork = await call(client, 'arrange_board', {
      action: 'move_fork',
      forkId: mainForkId,
      column: 'platform',
    });
    expect(mainFork.value.status).toBe('failed');
    const other = seedConversation(store);
    const foreign = await call(client, 'arrange_board', {
      action: 'move_fork',
      forkId: other.mainForkId,
      column: null,
    });
    expect(foreign.isError).toBe(true);
    const unknown = await call(client, 'arrange_board', { action: 'delete_column', column: 'x' });
    expect(unknown.value.detail).toMatch(/no column/);
  });

  it('lists notes as an index, reads them by id and finds them by their words', async () => {
    const { connect, call, lease, store, explorationId } = await setup();
    const group = store.createNoteGroup(explorationId, { name: 'Facts' });
    const note = store.createNote(explorationId, { groupId: group.id, topic: 'Redis' });
    store.updateNote(note.id, { description: 'Use Redis for the session cache.' });
    const client = await connect(lease.toolsToken);

    const listed = await call(client, 'list_notes', {});
    expect(listed.value.groups[0].notes[0]).toMatchObject({ id: note.id, length: 32 });
    expect(listed.value.groups[0].notes[0]).not.toHaveProperty('description');
    const read = await call(client, 'read_notes', { noteIds: [note.id] });
    expect(read.value.notes[0]).toMatchObject({ description: 'Use Redis for the session cache.' });
    const found = await call(client, 'search_notes', { query: 'session cache' });
    expect(found.value.notes).toEqual([
      {
        id: note.id,
        groupId: group.id,
        topic: 'Redis',
        snippet: 'Use Redis for the session cache.',
      },
    ]);
  });

  it('pages back through a fork with a cursor', async () => {
    const { connect, call, lease, mainForkId } = await setup();
    const client = await connect(lease.toolsToken);
    const latest = await call(client, 'read_fork', { forkId: mainForkId, limit: 1 });
    expect(latest.value.messages.map((message: { text: string }) => message.text)).toEqual([
      'Note this down',
    ]);
    expect(latest.value.messages[0].createdAt).toEqual(expect.any(Number));
    const earlier = await call(client, 'read_fork', {
      forkId: mainForkId,
      limit: 2,
      before: latest.value.nextBefore,
    });
    expect(earlier.value.messages.map((message: { role: string }) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(earlier.value.nextBefore).toBeNull();
  });

  it("adds the fork's Brief to the first page only, and null when it has none", async () => {
    const { connect, call, lease, clock, mainForkId } = await setup();
    const client = await connect(lease.toolsToken);
    const without = await call(client, 'read_fork', { forkId: mainForkId, limit: 1 });
    expect(without.value.brief).toBeNull();

    clock.now = 6_000_000;
    const { value: posted } = await call(client, 'add_part', {
      text: 'Noted.',
      brief: 'Where it stands.',
    });
    const first = await call(client, 'read_fork', { forkId: mainForkId, limit: 1 });
    expect(first.value.brief).toEqual({
      forkId: mainForkId,
      text: 'Where it stands.',
      updatedAt: 6_000_000,
      coversMessageId: posted.messageId,
      writtenAt: 6_000_000,
      writtenMessageId: posted.messageId,
    });
    expect(first.value.messages.map((message: { text: string }) => message.text)).toEqual([
      'Noted.',
    ]);
    const older = await call(client, 'read_fork', {
      forkId: mainForkId,
      limit: 1,
      before: first.value.nextBefore,
    });
    expect(older.value).not.toHaveProperty('brief');
    expect(older.value.messages).toHaveLength(1);
  });

  it('reads longer messages on request, in pages that stay within a tool result', async () => {
    const { connect, call, lease, mainForkId, clock } = await setup();
    const client = await connect(lease.toolsToken);
    await call(client, 'add_part', { text: 'a'.repeat(30_000) });
    // Long enough after the first part that the second starts an answer of its own.
    clock.now += 30_000;
    await call(client, 'add_part', { text: 'b'.repeat(30_000) });
    const sizes = (page: { messages: { text: string; truncated: boolean }[] }) =>
      page.messages.map((message) => [message.text.length, message.truncated]);

    const cut = await call(client, 'read_fork', { forkId: mainForkId, limit: 2 });
    expect(sizes(cut.value)).toEqual([
      [2_001, true],
      [2_001, true],
    ]);
    const longer = await call(client, 'read_fork', {
      forkId: mainForkId,
      limit: 2,
      maxChars: 5_000,
    });
    expect(sizes(longer.value)).toEqual([
      [5_001, true],
      [5_001, true],
    ]);
    const whole = await call(client, 'read_fork', { forkId: mainForkId, limit: 2, maxChars: 0 });
    expect(sizes(whole.value)).toEqual([[30_000, false]]);
    const before = await call(client, 'read_fork', {
      forkId: mainForkId,
      limit: 2,
      maxChars: 0,
      before: whole.value.nextBefore,
    });
    expect(sizes(before.value)).toEqual([
      ['Note this down'.length, false],
      [30_000, false],
    ]);
  });

  it("keeps to the job's chat and stops working when the lease ends", async () => {
    const { connect, call, lease, store, runs, mainForkId } = await setup();
    const other = store.createExploration({ title: 'Other' });
    const client = await connect(lease.toolsToken);
    const foreign = await call(client, 'read_fork', { forkId: other.mainFork.id });
    expect(foreign).toMatchObject({ isError: true, value: expect.stringContaining('not found') });

    runs.release(mainForkId, lease.leaseId);
    await expect(connect(lease.toolsToken)).rejects.toThrow();
  });

  it('drafts a comment in another fork for the user to send, never in its own', async () => {
    const { connect, call, lease, store, runs, explorationId, mainForkId, answer } = await setup();
    const side = store.forkAtAnswer(answer.id);
    const empty = await call(await connect(lease.toolsToken), 'draft_comment', {
      forkId: side.id,
      text: 'Too early',
    });
    expect(empty).toMatchObject({ isError: true, value: expect.stringContaining('no message') });
    store.submit(explorationId, side.id, 'Side question');
    const sideLease = runs.claim(side.id, 'runner-b')!;
    const [sideQuestion] = runs.pendingInput(side.id, sideLease.leaseId);
    const other = store.createExploration({ title: 'Other' });
    const client = await connect(lease.toolsToken);

    const drafted = await call(client, 'draft_comment', {
      forkId: side.id,
      text: 'From the main fork: check this.',
    });
    expect(drafted.isError).toBe(false);
    const comment = store
      .snapshot(explorationId)
      .comments.find((each) => each.id === drafted.value.commentId);
    expect(comment).toMatchObject({
      viewForkId: side.id,
      messageId: sideQuestion!.id,
      quote: '',
      body: 'From the main fork: check this.',
      status: 'draft',
      draftedByForkId: mainForkId,
    });
    store.submit(explorationId, side.id, '');
    const sent = runs.pendingInput(side.id, sideLease.leaseId).at(-1);
    expect(sent!.text).toBe(
      `[c:${comment!.id}]\nDrafted by the fork ${mainForkId}.\nFrom the main fork: check this.`,
    );

    const own = await call(client, 'draft_comment', { forkId: mainForkId, text: 'Hi' });
    expect(own).toMatchObject({ isError: true, value: expect.stringContaining('another fork') });
    const foreign = await call(client, 'draft_comment', { forkId: other.mainFork.id, text: 'Hi' });
    expect(foreign).toMatchObject({ isError: true, value: expect.stringContaining('not found') });
  });

  it('replaces the text of its own draft by id, live, and never a draft that is not its own', async () => {
    const { connect, call, lease, store, runs, events, explorationId, mainForkId, answer } =
      await setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Side question');
    const sideLease = runs.claim(side.id, 'runner-b')!;
    const [sideQuestion] = runs.pendingInput(side.id, sideLease.leaseId);
    const client = await connect(lease.toolsToken);
    const drafted = await call(client, 'draft_comment', { forkId: side.id, text: 'First try' });
    const commentId = drafted.value.commentId;
    events.length = 0;

    const edited = await call(client, 'draft_comment', {
      forkId: side.id,
      commentId,
      text: 'Second try',
      messageId: answer.id,
    });
    expect(edited).toMatchObject({ isError: false, value: { commentId, messageId: answer.id } });
    const comments = store.snapshot(explorationId).comments;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      body: 'Second try',
      messageId: answer.id,
      draftedByForkId: mainForkId,
      status: 'draft',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'comment.updated',
        comment: expect.objectContaining({ id: commentId, body: 'Second try' }),
      }),
    );
    const notShown = await call(client, 'draft_comment', {
      forkId: side.id,
      commentId,
      text: 'Third',
      messageId: 'msg_made_up',
    });
    expect(notShown).toMatchObject({ isError: true, value: expect.stringContaining('not shown') });
    const wrongFork = await call(client, 'draft_comment', {
      forkId: mainForkId,
      commentId,
      text: 'Third',
    });
    expect(wrongFork).toMatchObject({ isError: true, value: expect.stringContaining(side.id) });

    // Another fork's draft, and one the user wrote, are not this fork's to change.
    const sideClient = await connect(sideLease.toolsToken);
    const notOwn = await call(sideClient, 'draft_comment', {
      forkId: side.id,
      commentId,
      text: 'Hijack',
    });
    expect(notOwn).toMatchObject({ isError: true, value: expect.stringContaining('not drafted') });
    const users = store.createComment(explorationId, {
      messageId: sideQuestion!.id,
      viewForkId: side.id,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'Mine',
    });
    const userOwned = await call(client, 'draft_comment', {
      forkId: side.id,
      commentId: users.id,
      text: 'Hijack',
    });
    expect(userOwned).toMatchObject({
      isError: true,
      value: expect.stringContaining('not drafted'),
    });
    expect(
      store
        .snapshot(explorationId)
        .comments.map((comment) => comment.body)
        .sort(),
    ).toEqual(['Mine', 'Second try']);
  });

  it("lets the last write win over the user's edits, until the user sends the draft", async () => {
    const { connect, call, lease, store, runs, explorationId, answer } = await setup();
    const side = store.forkAtAnswer(answer.id);
    store.submit(explorationId, side.id, 'Side question');
    const sideLease = runs.claim(side.id, 'runner-b')!;
    // Taking the input lands the question in the fork, for the drafts to comment on.
    runs.pendingInput(side.id, sideLease.leaseId);
    const client = await connect(lease.toolsToken);
    const draft = async () =>
      (await call(client, 'draft_comment', { forkId: side.id, text: 'Draft' })).value.commentId;
    const edit = (commentId: string, messageId?: string) =>
      call(client, 'draft_comment', {
        forkId: side.id,
        commentId,
        text: 'Rewritten',
        ...(messageId ? { messageId } : {}),
      });
    const commentOf = (commentId: string) =>
      store.snapshot(explorationId).comments.find((comment) => comment.id === commentId)!;

    // An open editor doesn't lock the draft; the user's later Save writes over the correction.
    const beingEdited = await draft();
    store.updateComment(beingEdited, { editBody: 'Draft, half rewritten by the user' });
    expect((await edit(beingEdited)).isError).toBe(false);
    expect(commentOf(beingEdited)).toMatchObject({
      body: 'Rewritten',
      editBody: 'Draft, half rewritten by the user',
    });
    store.updateComment(beingEdited, { body: 'The user saved this', editBody: null });
    expect(commentOf(beingEdited).body).toBe('The user saved this');

    const edited = await draft();
    store.updateComment(edited, { body: 'The user rewrote it', editBody: null });
    expect((await edit(edited)).isError).toBe(false);
    expect(commentOf(edited).body).toBe('Rewritten');

    // A draft grouped to start a fork stays in its group when corrected and moved.
    const grouped = await draft();
    const partner = await draft();
    store.joinForkGroup(grouped, { memberIds: [partner], groupId: 'group_1' });
    expect((await edit(grouped, answer.id)).isError).toBe(false);
    expect(commentOf(grouped)).toMatchObject({
      body: 'Rewritten',
      messageId: answer.id,
      forkGroupId: 'group_1',
    });

    const other = seedConversation(store);
    const foreign = store.createComment(other.explorationId, {
      messageId: other.answer.id,
      viewForkId: other.mainForkId,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'Elsewhere',
    });
    expect(await edit(foreign.id)).toMatchObject({
      isError: true,
      value: expect.stringContaining('does not exist'),
    });

    store.submit(explorationId, side.id, '');
    expect(await edit(edited)).toMatchObject({
      isError: true,
      value: expect.stringContaining('Draft a new comment instead'),
    });
  });

  it('lets a separate fork read only itself', async () => {
    const { connect, call, lease, store, mainForkId, answer } = await setup();
    const side = store.forkAtAnswer(answer.id);
    store.setForkAwareness(mainForkId, 'separate');
    const client = await connect(lease.toolsToken);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).not.toContain('list_forks');
    expect(tools).not.toContain('draft_comment');
    expect(await call(client, 'read_fork', { forkId: side.id })).toMatchObject({ isError: true });
    expect(await call(client, 'read_fork', { forkId: mainForkId })).toMatchObject({
      isError: false,
    });
  });

  it("lists the chat's request cards and reads them whole, without the user's edits in progress", async () => {
    const { connect, call, lease, store, mainForkId } = await setup();
    const client = await connect(lease.toolsToken);
    const asked = await call(client, 'add_note_group', { name: 'Ideas' });
    const requestId = asked.value.requestId;
    const requests = new RequestStore(store);
    requests.saveDraft(requestId, { items: [], reason: 'not yet', allowAreas: [] });

    expect((await call(client, 'list_requests')).value).toEqual({
      requests: [
        expect.objectContaining({
          id: requestId,
          forkId: mainForkId,
          status: 'waiting',
          items: [expect.objectContaining({ description: 'Add the note group "Ideas"' })],
        }),
      ],
      more: 0,
    });
    expect((await call(client, 'list_requests', { status: 'approved' })).value.requests).toEqual(
      [],
    );
    const { value: read } = await call(client, 'list_requests', { requestIds: [requestId] });
    expect(read.requests[0]).toMatchObject({
      id: requestId,
      items: [{ original: { name: 'Ideas' } }],
    });
    expect(read.requests[0]).not.toHaveProperty('draft');

    // A card of another chat looks like none at all.
    const other = seedConversation(store);
    const foreign = requests.request(other.mainForkId, 'fork', {
      kind: 'note_group',
      groupId: 'grp_foreign0001',
      name: 'x',
      checklist: false,
    });
    const refused = await call(client, 'list_requests', { requestIds: [foreign.requestId] });
    expect(refused).toMatchObject({ isError: true, value: expect.stringContaining('not found') });
  });

  it('shows a separate fork only the cards it asked for', async () => {
    const { connect, call, lease, store, mainForkId, answer } = await setup();
    const side = store.forkAtAnswer(answer.id);
    const sideCard = new RequestStore(store).request(side.id, 'fork', {
      kind: 'note_group',
      groupId: 'grp_side000001',
      name: 'Side',
      checklist: false,
    });
    store.setForkAwareness(mainForkId, 'separate');
    const client = await connect(lease.toolsToken);
    await call(client, 'add_note_group', { name: 'Main' });
    const { value: index } = await call(client, 'list_requests', { forkId: side.id });
    expect(index.requests.map((card: { forkId: string }) => card.forkId)).toEqual([mainForkId]);
    const refused = await call(client, 'list_requests', { requestIds: [sideCard.requestId] });
    expect(refused.isError).toBe(true);
  });
});

describe('factory tools', () => {
  it('are offered to a coding fork only', async () => {
    const { connect, lease, store, mainForkId } = await setup();
    const names = async () =>
      (await (await connect(lease.toolsToken)).listTools()).tools.map((tool) => tool.name);
    const factoryTools = ['start_factory', 'stop_factory', 'post_review_gate'];

    const chatFork = await names();
    store.setForkCoding(mainForkId, true);
    const codingFork = await names();

    expect(chatFork.filter((name) => factoryTools.includes(name))).toEqual([]);
    expect(codingFork).toEqual(expect.arrayContaining(factoryTools));
  });

  it('start a run that the fork can then stop', async () => {
    const { connect, call, lease, store, runs, mainForkId } = await setup();
    store.setForkCoding(mainForkId, true);
    const client = await connect(lease.toolsToken);

    const started = await call(client, 'start_factory', { task: 'Add a button' });
    const again = await call(client, 'start_factory', { task: 'Add a button' });
    await call(client, 'stop_factory', { reason: 'Not now' });

    expect(started.value).toMatchObject({ state: 'building' });
    expect(again).toMatchObject({ isError: true });
    expect(runs.factory.latestRun(mainForkId)).toMatchObject({
      state: 'stopped',
      stopReason: 'cancelled',
    });
  });
});
