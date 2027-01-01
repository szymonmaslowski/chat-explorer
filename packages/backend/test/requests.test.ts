import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { Database } from '../src/db/database.js';
import { migrations } from '../src/db/schema.js';
import {
  defaultAutonomousForksPerHour,
  type ActionRequest,
  type BoardBefore,
  type RequestAction,
  type RequestItem,
} from '@chat-explorer/shared/requests.js';
import type { ArrangeBoardInput, RunnerCapabilities } from '@chat-explorer/shared/types.js';
import { actionFromTool } from '../src/api/request-tools.js';
import { newPrefixedId } from '../src/store/ids.js';
import { outcomeText, RequestStore, runDeferredOnTurnEnd } from '../src/store/requests.js';
import { createTestApp, createTestStore, seedConversation } from './helpers.js';

function setup(capabilities: RunnerCapabilities | null = null) {
  const context = createTestStore();
  const conversation = seedConversation(context.store);
  const requests = new RequestStore(context.store, () => capabilities);
  return { ...context, ...conversation, requests };
}

const forkAction = (overrides: Partial<Extract<RequestAction, { kind: 'fork' }>> = {}) =>
  ({
    kind: 'fork',
    forkId: newPrefixedId('fork'),
    title: 'Settings page',
    brief: 'Build the settings page.',
    awareness: 'aware',
    coding: false,
    model: null,
    hosts: [],
    registries: [],
    credentials: [],
    ...overrides,
  }) satisfies RequestAction;

const capabilities: RunnerCapabilities = {
  coding: true,
  codingOff: null,
  allowedHosts: ['github.com:443', '*.example.com:443'],
  privateHosts: [],
  credentials: [{ name: 'gh', type: 'token', hosts: ['github.com:443'] }],
  limits: { memory: '4g', cpus: null, processes: 100, workspaceLimitGb: 10 },
  configHash: 'x',
};

describe('action requests', () => {
  it('stores a request without running it, and joins the requests of one turn in one card', () => {
    const { store, requests, explorationId, mainForkId, events } = setup();
    const first = requests.request(mainForkId, 'fork', forkAction());
    expect(first.status).toBe('waiting for approval');
    expect(first.forkId).toMatch(/^fork_/);
    expect(store.snapshot(explorationId).forks).toHaveLength(1);
    const second = requests.request(mainForkId, 'fork', forkAction({ title: 'Sticky header' }));
    expect(second.requestId).toBe(first.requestId);
    const [request] = store.snapshot(explorationId).requests;
    expect(request?.items).toHaveLength(2);
    expect(request?.status).toBe('waiting');
    expect(request?.afterMessageId).toBe(store.fork(mainForkId).tipMessageId);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['request.created', 'request.updated']),
    );
  });

  it('approves all: the fork starts with its settings and its brief as the first message', () => {
    const { store, requests, mainForkId } = setup();
    const action = forkAction({ coding: true, awareness: 'separate', model: 'opus' });
    const { requestId, forkId } = requests.request(mainForkId, 'fork', action);
    const decided = requests.decide(requestId!, { decision: 'approve' });
    expect(decided.status).toBe('approved');
    expect(decided.decidedBy).toBe('user');
    expect(decided.items[0]).toMatchObject({ outcome: 'done', resultId: forkId });
    const fork = store.fork(forkId!);
    expect(fork).toMatchObject({
      parentForkId: mainForkId,
      summary: 'Settings page',
      coding: true,
      awareness: 'separate',
      model: 'opus',
    });
    expect(fork.baseMessageId).toBe(store.fork(mainForkId).tipMessageId);
    const read = store.readFork(forkId!);
    expect(read.messages.at(-1)).toMatchObject({ role: 'user', text: 'Build the settings page.' });
  });

  it('approves only the ticked items, and the others keep waiting on the open card', () => {
    const { store, requests, explorationId, mainForkId, clock } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    clock.now += 1_000;

    const decided = requests.decide(a.requestId, {
      decision: 'approve',
      items: [
        { id: a.itemId, selected: true },
        { id: b.itemId, selected: false },
      ],
    });

    expect(decided).toMatchObject({
      status: 'waiting',
      decidedAt: clock.now,
      items: [
        { outcome: 'done', decidedAt: clock.now, decidedBy: 'user' },
        { outcome: null, final: null },
      ],
    });
    expect(decided.items[1]?.decidedAt).toBeUndefined();
    expect(store.snapshot(explorationId).forks.map((fork) => fork.id)).not.toContain(b.forkId);
  });

  it('rejects only the ticked items, each with the reason, which the draft then drops', () => {
    const { requests, mainForkId } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    requests.saveDraft(a.requestId, { items: [], reason: 'Not A', allowAreas: [] });

    const decided = requests.decide(a.requestId, {
      decision: 'reject',
      items: [{ id: a.itemId, selected: true }],
      reason: 'Not A',
    });

    expect(decided).toMatchObject({
      status: 'waiting',
      reason: 'Not A',
      items: [
        { id: a.itemId, outcome: 'rejected', reason: 'Not A', decidedBy: 'user' },
        { id: b.itemId, outcome: null },
      ],
      draft: { items: [], reason: '' },
    });
  });

  it.each([
    ['approved, as an item ran', 'approve', 'approved'],
    ['rejected, as no item ran', 'reject', 'rejected'],
  ] as const)('closes the card at its last decision: %s', (_name, first, status) => {
    const { requests, mainForkId, clock } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    requests.decide(a.requestId, { decision: first, items: [{ id: a.itemId, selected: true }] });
    clock.now += 1_000;

    const decided = requests.decide(a.requestId, {
      decision: 'reject',
      items: [{ id: b.itemId, selected: true }],
    });

    expect(decided).toMatchObject({ status, decidedAt: clock.now, draft: null });
    expect(decided.items.map((item) => item.outcome)).toEqual([
      first === 'approve' ? 'done' : 'rejected',
      'rejected',
    ]);
  });

  it('refuses a decision naming an item another device decided, and runs nothing of it', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    requests.decide(a.requestId, { decision: 'reject', items: [{ id: a.itemId, selected: true }] });

    expect(() =>
      requests.decide(a.requestId, {
        decision: 'approve',
        items: [
          { id: a.itemId, selected: true },
          { id: b.itemId, selected: true },
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'already_decided',
        message: expect.stringContaining('"Start a new fork "A"'),
      }),
    );
    expect(requests.get(a.requestId).items.map((item) => item.outcome)).toEqual(['rejected', null]);
    expect(store.snapshot(explorationId).forks.map((fork) => fork.id)).not.toContain(b.forkId);
  });

  it('rejects all, with the reason', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const { requestId } = requests.request(mainForkId, 'fork', forkAction());
    const decided = requests.decide(requestId!, { decision: 'reject', reason: 'Not now' });
    expect(decided).toMatchObject({ status: 'rejected', reason: 'Not now', decidedBy: 'user' });
    expect(decided.items[0]?.outcome).toBe('rejected');
    expect(store.snapshot(explorationId).forks).toHaveLength(1);
  });

  it('runs the edited version and keeps both versions', () => {
    const { store, requests, mainForkId } = setup();
    const { requestId, forkId } = requests.request(
      mainForkId,
      'fork',
      forkAction({ coding: true }),
    );
    const { id: itemId, original } = requests.get(requestId!).items[0]!;
    const edited = { ...original, brief: 'Build it smaller.', coding: false } as RequestAction;
    const decided = requests.decide(requestId!, {
      decision: 'approve',
      items: [{ id: itemId, selected: true, action: edited }],
    });
    expect(decided.items[0]?.original).toEqual(original);
    expect(decided.items[0]?.final).toEqual(edited);
    expect(store.fork(forkId!).coding).toBe(false);
    expect(store.readFork(forkId!).messages.at(-1)?.text).toBe('Build it smaller.');
  });

  it("refuses an edit that changes the item's kind or the id it creates", () => {
    const { requests, mainForkId } = setup();
    const original = forkAction();
    const { requestId } = requests.request(mainForkId, 'fork', original);
    const itemId = requests.get(requestId!).items[0]!.id;
    expect(() =>
      requests.decide(requestId!, {
        decision: 'approve',
        items: [{ id: itemId, selected: true, action: { ...original, forkId: 'fork_0000000000' } }],
      }),
    ).toThrow(/id/);
    expect(requests.get(requestId!).status).toBe('waiting');
  });

  it('refuses an unknown fork and a fork of another chat', () => {
    const { store, requests, mainForkId } = setup();
    const other = seedConversation(store);
    expect(() =>
      requests.request(mainForkId, 'fork', {
        kind: 'message',
        forkId: 'fork_nothere00',
        text: 'Hi',
      }),
    ).toThrow(/not found/);
    expect(() =>
      requests.request(mainForkId, 'fork', {
        kind: 'message',
        forkId: other.mainForkId,
        text: 'Hi',
      }),
    ).toThrow(/not found/);
  });

  it('refuses a second decision on the same request', () => {
    const { requests, mainForkId } = setup();
    const { requestId } = requests.request(mainForkId, 'fork', forkAction());
    requests.decide(requestId!, { decision: 'reject' });
    expect(() => requests.decide(requestId!, { decision: 'approve' })).toThrow(/already decided/);
  });

  it('runs a message to a fork of the same batch after the fork, in order', () => {
    const { store, requests, mainForkId } = setup();
    const { requestId, forkId } = requests.request(mainForkId, 'fork', forkAction());
    requests.request(mainForkId, 'fork', { kind: 'message', forkId: forkId!, text: 'And tests.' });
    const decided = requests.decide(requestId!, { decision: 'approve' });
    expect(decided.items.map((item) => item.outcome)).toEqual(['done', 'done']);
    const texts = store
      .readFork(forkId!)
      .messages.slice(-2)
      .map((message) => message.text);
    expect(texts[0]).toBe('Build the settings page.');
    expect(texts[1]).toContain('And tests.');
  });

  it('refuses to approve a message to a fork whose item still waits, naming that item', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const fork = requests.request(mainForkId, 'fork', forkAction());
    const message = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: fork.forkId!,
      text: 'And tests.',
    });

    expect(() =>
      requests.decide(fork.requestId, {
        decision: 'approve',
        items: [{ id: message.itemId, selected: true }],
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'invalid',
        message: expect.stringContaining('Approve "Start a new fork "Settings page"'),
      }),
    );
    expect(requests.get(fork.requestId).items.map((item) => item.outcome)).toEqual([null, null]);
    expect(store.snapshot(explorationId).forks).toHaveLength(1);
  });

  it('rejects the waiting items that work on a fork when its item is rejected, saying so', () => {
    const { requests, mainForkId } = setup();
    const fork = requests.request(mainForkId, 'fork', forkAction());
    const message = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: fork.forkId!,
      text: 'And tests.',
    });
    const other = requests.request(mainForkId, 'fork', forkAction({ title: 'Other' }));

    const decided = requests.decide(fork.requestId, {
      decision: 'reject',
      items: [{ id: fork.itemId, selected: true }],
      reason: 'No fork',
    });

    expect(decided.items).toMatchObject([
      { id: fork.itemId, outcome: 'rejected', reason: 'No fork' },
      {
        id: message.itemId,
        outcome: 'rejected',
        detail: expect.stringContaining(fork.forkId!),
      },
      { id: other.itemId, outcome: null },
    ]);
  });

  it('puts a later request on a fork a waiting card will create on that card', () => {
    const { store, requests, mainForkId } = setup();
    const first = requests.request(mainForkId, 'fork', forkAction());
    // Claude answers in between, so this turn's requests would start a new card.
    store.addRunnerAnswer(mainForkId, 'Asked for the fork.');
    const second = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: first.forkId!,
      text: 'Hello',
    });
    expect(second.requestId).toBe(first.requestId);
    expect(second.detail).toContain(first.forkId);
    const decided = requests.decide(first.requestId!, { decision: 'reject' });
    expect(decided.items.map((item) => item.outcome)).toEqual(['rejected', 'rejected']);
  });

  it("applies the runner's ceilings when asked and when edited values run", () => {
    const { requests, mainForkId } = setup(capabilities);
    expect(() =>
      requests.request(mainForkId, 'fork', forkAction({ hosts: ['evil.org:443'] })),
    ).toThrow(/beyond the hosts/);
    expect(() =>
      requests.request(mainForkId, 'fork', forkAction({ credentials: ['nope'] })),
    ).toThrow(/no credential/);
    const ok = forkAction({ hosts: ['api.example.com:443'], credentials: ['gh'] });
    const { requestId } = requests.request(mainForkId, 'fork', ok);
    const itemId = requests.get(requestId!).items[0]!.id;
    const decided = requests.decide(requestId!, {
      decision: 'approve',
      items: [{ id: itemId, selected: true, action: { ...ok, hosts: ['evil.org:443'] } }],
    });
    expect(decided.items[0]).toMatchObject({ outcome: 'failed' });
    expect(decided.items[0]?.detail).toMatch(/beyond the hosts/);
  });

  it('changes the settings of an existing fork', () => {
    const { store, requests, mainForkId, answer } = setup();
    const fork = store.forkAtAnswer(answer.id);
    const { requestId } = requests.request(mainForkId, 'fork', {
      kind: 'fork_settings',
      forkId: fork.id,
      changes: { coding: true, title: 'Coding fork', model: 'opus', registries: ['npm'] },
    });
    requests.decide(requestId!, { decision: 'approve' });
    expect(store.fork(fork.id)).toMatchObject({
      coding: true,
      summary: 'Coding fork',
      model: 'opus',
      network: { hosts: [], registries: ['npm'], credentials: [] },
    });
  });

  it('reports decided requests to the Claude that asked, once', () => {
    const { requests, mainForkId } = setup();
    const { requestId } = requests.request(mainForkId, 'fork', forkAction());
    expect(requests.takeOutcomes(mainForkId)).toBeNull();
    const { id: itemId, original } = requests.get(requestId!).items[0]!;
    requests.decide(requestId!, {
      decision: 'approve',
      items: [
        { id: itemId, selected: true, action: { ...original, brief: 'Smaller.' } as RequestAction },
      ],
    });
    const text = requests.takeOutcomes(mainForkId);
    expect(text).toContain(`Request ${requestId}, approved by the user`);
    expect(text).toContain('done');
    expect(text).toContain('The user edited it; now brief: "Smaller."');
    expect(requests.takeOutcomes(mainForkId)).toBeNull();
  });
});

describe('what the agent hears of a partly decided card', () => {
  const twoForks = () => {
    const context = setup();
    const a = context.requests.request(context.mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = context.requests.request(context.mainForkId, 'fork', forkAction({ title: 'B' }));
    return { ...context, a, b };
  };
  const itemLines = (text: string | null) =>
    (text ?? '').split('\n').filter((line) => line.startsWith('  - '));

  it('lists the items decided since it last heard, once, then names those still waiting', () => {
    const { requests, mainForkId, a, b } = twoForks();
    requests.decide(a.requestId, {
      decision: 'approve',
      items: [{ id: a.itemId, selected: true }],
    });

    const first = requests.takeOutcomes(mainForkId);

    expect(itemLines(first)).toEqual([
      expect.stringMatching(/^ {2}- Start a new fork "A".*: done/),
    ]);
    expect(first?.split('\n').at(-1)).toMatch(/^ {2}[^-].*Start a new fork "B"/);
    expect(requests.takeOutcomes(mainForkId)).toBeNull();
    // Decided at the same moment it last heard, the second decision is news all the same.
    requests.decide(a.requestId, { decision: 'reject', items: [{ id: b.itemId, selected: true }] });
    const second = requests.takeOutcomes(mainForkId);
    expect(second?.split('\n').slice(1)).toEqual([
      expect.stringContaining(`Request ${a.requestId}`),
      expect.stringMatching(/^ {2}- Start a new fork "B".*: rejected/),
    ]);
  });

  it('shows every item in the history, with its outcome or waiting', () => {
    const { requests, mainForkId, a } = twoForks();
    requests.decide(a.requestId, {
      decision: 'approve',
      items: [{ id: a.itemId, selected: true }],
    });

    const [record] = requests.historyRecords(mainForkId);

    expect(itemLines(record!.text)).toEqual([
      expect.stringMatching(/"A".*: done/),
      expect.stringMatching(/"B".*: waiting$/),
    ]);
  });
});

describe('the decide API', () => {
  it('approves over HTTP and shows the request in the snapshot and the change log', async () => {
    const { store, request, runs: _runs } = createTestApp();
    const { mainForkId, explorationId } = seedConversation(store);
    const requests = new RequestStore(store);
    const seq = store.latestChangeSeq();
    const { requestId, forkId } = requests.request(mainForkId, 'fork', forkAction());
    const changes = store.changesSince(explorationId, seq);
    expect(changes.requests.map((each) => each.id)).toEqual([requestId]);
    const response = await request(`/api/requests/${requestId!}/decide`, {
      method: 'POST',
      json: { decision: 'approve' },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('approved');
    expect(store.fork(forkId!).parentForkId).toBe(mainForkId);
    const again = await request(`/api/requests/${requestId!}/decide`, {
      method: 'POST',
      json: { decision: 'reject' },
    });
    expect(again.status).toBe(409);
  });
});

describe('the autonomous setting', () => {
  it('runs an allowed area at once, logged with the setting as the decider', () => {
    const { store, requests, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    store.setForkAutonomous(mainForkId, ['messages']);
    const result = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: child.id,
      text: 'Carry on.',
    });
    expect(result.status).toBe('done');
    expect(store.readFork(child.id).messages.at(-1)?.text).toContain('Carry on.');
    const request = requests.get(result.requestId!);
    expect(request).toMatchObject({ status: 'approved', decidedBy: 'autonomous' });
    // Claude heard it in the tool's result.
    expect(requests.takeOutcomes(mainForkId)).toBeNull();
  });

  it('needs a card for an area that is not ticked', () => {
    const { store, requests, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    store.setForkAutonomous(mainForkId, ['forks']);
    const result = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: child.id,
      text: 'Carry on.',
    });
    expect(result.status).toBe('waiting for approval');
  });

  it('never covers container settings, credentials or the model', () => {
    const { store, requests, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    store.setForkAutonomous(mainForkId, ['forks', 'fork_options']);
    for (const action of [
      forkAction({ coding: true }),
      forkAction({ registries: ['npm'] }),
      forkAction({ credentials: ['gh'] }),
      forkAction({ hosts: ['api.example.com:443'] }),
      forkAction({ model: 'opus' }),
    ]) {
      expect(requests.request(mainForkId, 'fork', action).status).toBe('waiting for approval');
    }
    const settings = (changes: Record<string, unknown>) =>
      requests.request(mainForkId, 'fork', { kind: 'fork_settings', forkId: child.id, changes })
        .status;
    expect(settings({ coding: true })).toBe('waiting for approval');
    expect(settings({ registries: ['npm'] })).toBe('waiting for approval');
    expect(settings({ title: 'Renamed', awareness: 'separate' })).toBe('done');
    expect(store.fork(child.id)).toMatchObject({ summary: 'Renamed', awareness: 'separate' });
  });

  it('turns the sixth new fork within an hour into a card', () => {
    const { store, requests, mainForkId, clock } = setup();
    store.setForkAutonomous(mainForkId, ['forks']);
    const statuses = Array.from(
      { length: 6 },
      () => requests.request(mainForkId, 'fork', forkAction()).status,
    );
    expect(statuses).toEqual(['done', 'done', 'done', 'done', 'done', 'waiting for approval']);
    clock.now += 60 * 60 * 1000 + 1;
    expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('done');
  });

  it("takes the cap from the runner's config", () => {
    const { store, requests, mainForkId } = setup({ ...capabilities, autonomousForksPerHour: 1 });
    store.setForkAutonomous(mainForkId, ['forks']);
    expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('done');
    expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('waiting for approval');
  });

  it('archives and restores past the cap, which counts new forks only', () => {
    const { store, requests, mainForkId, answer } = setup({
      ...capabilities,
      autonomousForksPerHour: 1,
    });
    const child = store.forkAtAnswer(answer.id);
    store.setForkAutonomous(mainForkId, ['forks']);
    expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('done');
    const archive = (archived: boolean) =>
      requests.request(mainForkId, 'fork', { kind: 'fork_archive', forkId: child.id, archived })
        .status;
    expect([archive(true), archive(false), archive(true)]).toEqual(['done', 'done', 'done']);
    expect(store.fork(child.id).archivedAt).not.toBeNull();
    expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('waiting for approval');
  });

  it('is only for the main fork to coordinate', () => {
    const { store, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    expect(store.setForkCoordination(mainForkId, true).coordination).toBe(true);
    expect(() => store.setForkCoordination(child.id, true)).toThrow(/main fork/);
    expect(() => store.setForkAutonomous(child.id, ['nope' as never])).toThrow(/no autonomous/);
  });
});

describe('turning an Autonomous area on', () => {
  const note = (groupId: string, topic: string): RequestAction => ({
    kind: 'notes',
    groupId,
    notes: [{ topic }],
    sourceMessageId: null,
  });

  it('runs the waiting items it covers, in card order, and leaves the rest waiting', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const group = store.createNoteGroup(explorationId, { name: 'G' });
    const first = requests.request(mainForkId, 'fork', note(group.id, 'First'));
    const fork = requests.request(mainForkId, 'fork', forkAction());
    requests.request(mainForkId, 'fork', note(group.id, 'Second'));

    requests.setForkAutonomous(mainForkId, ['notes']);

    expect(requests.get(first.requestId)).toMatchObject({
      status: 'waiting',
      decidedBy: 'autonomous',
      items: [
        { outcome: 'done', decidedBy: 'autonomous' },
        { id: fork.itemId, outcome: null },
        { outcome: 'done', decidedBy: 'autonomous' },
      ],
    });
    expect(store.snapshot(explorationId).notes.map((each) => each.topic)).toEqual([
      'First',
      'Second',
    ]);
    expect(requests.takeOutcomes(mainForkId)).toContain('run by the autonomous setting');
  });

  it('runs new forks up to the hourly cap, and the ones over it keep waiting', () => {
    const { requests, mainForkId } = setup();
    const asked = Array.from({ length: defaultAutonomousForksPerHour + 1 }, (_, index) =>
      requests.request(mainForkId, 'fork', forkAction({ title: `Fork ${index}` })),
    );

    requests.setForkAutonomous(mainForkId, ['forks']);

    expect(requests.get(asked[0]!.requestId).items.map((item) => item.outcome)).toEqual([
      ...Array<string>(defaultAutonomousForksPerHour).fill('done'),
      null,
    ]);
  });

  it("runs the card's other covered items when its Approve allows the area", () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const group = store.createNoteGroup(explorationId, { name: 'G' });
    const first = requests.request(mainForkId, 'fork', note(group.id, 'First'));
    requests.request(mainForkId, 'fork', note(group.id, 'Second'));

    const decided = requests.decide(first.requestId, {
      decision: 'approve',
      items: [{ id: first.itemId, selected: true }],
      allowAreas: ['notes'],
    });

    expect(decided).toMatchObject({
      status: 'approved',
      allowedAreas: ['notes'],
      items: [
        { outcome: 'done', decidedBy: 'user' },
        { outcome: 'done', decidedBy: 'autonomous' },
      ],
    });
  });

  it('leaves an item waiting while the item that creates its fork waits', () => {
    const { requests, mainForkId } = setup();
    const child = requests.request(mainForkId, 'fork', forkAction());
    const message = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: child.forkId!,
      text: 'Hello',
    });

    requests.setForkAutonomous(mainForkId, ['messages']);

    expect(requests.get(child.requestId).items).toMatchObject([
      { outcome: null },
      { id: message.itemId, outcome: null },
    ]);
  });
});

describe('the chats list', () => {
  it('marks a chat with a waiting request until it is decided', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const listed = () => store.listExplorations().find((each) => each.id === explorationId)!;
    expect(listed().waitingRequests).toBe(false);
    const { requestId } = requests.request(mainForkId, 'fork', forkAction());
    expect(listed().waitingRequests).toBe(true);
    requests.decide(requestId!, { decision: 'reject' });
    expect(listed().waitingRequests).toBe(false);
  });
});

describe('the settings API', () => {
  it("sets Coordination on the main fork only, and the Autonomous areas; Claude's tools can't", async () => {
    const { store, request } = createTestApp();
    const { mainForkId, answer } = seedConversation(store);
    const child = store.forkAtAnswer(answer.id);
    const patch = (forkId: string, setting: string, json: object) =>
      request(`/api/forks/${forkId}/${setting}`, { method: 'PATCH', json });
    expect((await patch(mainForkId, 'coordination', { coordination: true })).status).toBe(200);
    expect(store.fork(mainForkId).coordination).toBe(true);
    expect((await patch(child.id, 'coordination', { coordination: true })).status).toBe(400);
    expect((await patch(child.id, 'autonomous', { areas: ['notes', 'board'] })).status).toBe(200);
    expect(store.fork(child.id).autonomous).toEqual(['notes', 'board']);
    expect((await patch(child.id, 'autonomous', { areas: ['everything'] })).status).toBe(400);
  });
});

describe('notes and board as requests', () => {
  it('waits for approval for each write, and approving a deletion deletes the note', () => {
    const { store, requests, explorationId, mainForkId, answer } = setup();
    const group = store.createNoteGroup(explorationId, { name: 'Facts' });
    const note = store.createNote(explorationId, { groupId: group.id, topic: 'Redis' });
    const child = store.forkAtAnswer(answer.id);
    const newGroupId = 'grp0000new';
    const actions: RequestAction[] = [
      { kind: 'note_group', groupId: newGroupId, name: 'Ideas', checklist: false },
      { kind: 'notes', groupId: newGroupId, notes: [{ topic: 'Valkey' }], sourceMessageId: null },
      { kind: 'note_update', noteId: note.id, description: 'For sessions.' },
      { kind: 'note_category', groupId: group.id, from: 'Old', to: 'New' },
      { kind: 'note_group_change', noteId: note.id, groupId: newGroupId },
      { kind: 'board', input: { action: 'add_column', name: 'system' } },
      { kind: 'board', input: { action: 'move_fork', forkId: child.id, column: 'system' } },
      { kind: 'note_deletion', noteId: note.id },
    ];
    const results = actions.map((action) => requests.request(mainForkId, 'fork', action));
    expect(new Set(results.map((result) => result.status))).toEqual(
      new Set(['waiting for approval']),
    );
    const before = store.snapshot(explorationId);
    expect(before.noteGroups).toHaveLength(1);
    expect(before.notes).toHaveLength(1);
    expect(before.exploration.boardColumns).toEqual([]);

    const decided = requests.decide(results[0]!.requestId!, { decision: 'approve' });
    expect(decided.items.map((item) => item.outcome)).toEqual([
      'done',
      'done',
      'done',
      'failed', // There was no category Old to rename.
      'done',
      'done',
      'done',
      'done',
    ]);
    const after = store.snapshot(explorationId);
    expect(after.notes.map((each) => each.topic)).toEqual(['Valkey']);
    expect(after.exploration.boardColumns.map((column) => column.name)).toEqual(['system']);
    expect(store.fork(child.id).boardColumnId).toBe(after.exploration.boardColumns[0]!.id);
  });

  it('runs notes and the board at once under the Autonomous setting', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    store.setForkAutonomous(mainForkId, ['notes', 'board']);
    const group = requests.request(mainForkId, 'fork', {
      kind: 'note_group',
      groupId: 'grp0000aut',
      name: 'Auto',
      checklist: false,
    });
    expect(group).toMatchObject({ status: 'done', resultId: 'grp0000aut' });
    const board = requests.request(mainForkId, 'fork', {
      kind: 'board',
      input: { action: 'add_column', name: 'system' },
    });
    expect(board.status).toBe('done');
    expect(store.snapshot(explorationId).exploration.boardColumns).toHaveLength(1);
  });

  it('always asks before update_note, also for the topic of an untitled note', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const group = store.createNoteGroup(explorationId, {});
    const untitled = store.createNote(explorationId, { groupId: group.id, description: 'Bread' });
    const topic = requests.request(mainForkId, 'fork', {
      kind: 'note_update',
      noteId: untitled.id,
      topic: 'Bread',
    });
    expect(topic.status).toBe('waiting for approval');
    expect(store.note(untitled.id).topic).toBeNull();
  });

  it('sets a missing topic with set_note_topic, with no card, and never overwrites one', () => {
    const { store, requests, explorationId } = setup();
    const group = store.createNoteGroup(explorationId, {});
    const untitled = store.createNote(explorationId, { groupId: group.id, description: 'Bread' });
    const titled = store.createNote(explorationId, { groupId: group.id, topic: 'Milk' });
    expect(store.setMissingNoteTopic(untitled.id, 'Bread').topic).toBe('Bread');
    expect(() => store.setMissingNoteTopic(titled.id, 'Oat milk')).toThrow(/already has a topic/);
    expect(() => store.setMissingNoteTopic(untitled.id, 'Rye')).toThrow(/already has a topic/);
    expect(store.note(titled.id).topic).toBe('Milk');
    expect(store.note(untitled.id).topic).toBe('Bread');
    expect(requests.list(explorationId)).toEqual([]);
  });

  it('has dropped the old deletion flag column', () => {
    const { database } = setup();
    const columns = database
      .all<{ name: string }>("SELECT name FROM pragma_table_info('notes')")
      .map((column) => column.name);
    expect(columns).not.toContain('deletion_requested_at');
  });
});

describe('promised ids', () => {
  it('are checked by one lookup of the id, never by reading every request', () => {
    const { requests, database, mainForkId, store } = setup();
    // Many cards in the chat, so a scan would show.
    for (let index = 0; index < 5; index += 1) {
      requests.request(mainForkId, 'fork', forkAction());
      store.addRunnerAnswer(mainForkId, `Asked ${index}.`);
    }
    const promised = requests.request(mainForkId, 'fork', forkAction());
    const queries: string[] = [];
    const record =
      <Method extends (...args: never[]) => unknown>(method: Method) =>
      (sql: string, ...rest: unknown[]) => {
        queries.push(sql.replace(/\s+/g, ' '));
        return (method as unknown as (...args: unknown[]) => unknown).call(database, sql, ...rest);
      };
    const all = database.all.bind(database);
    const get = database.get.bind(database);
    database.all = record(all) as typeof database.all;
    database.get = record(get) as typeof database.get;
    try {
      const ok = requests.request(mainForkId, 'fork', {
        kind: 'message',
        forkId: promised.forkId!,
        text: 'Hi',
      });
      expect(ok.status).toBe('waiting for approval');
      expect(() =>
        requests.request(mainForkId, 'fork', {
          kind: 'message',
          forkId: 'fork_madeup0000',
          text: 'Hi',
        }),
      ).toThrow(/not found/);
    } finally {
      database.all = all;
      database.get = get;
    }
    // One lookup of the promise for each request, and one more to tell a made-up id from one a
    // decided request promised.
    expect(queries.filter((sql) => sql.includes('FROM request_promises'))).toHaveLength(3);
    expect(queries.some((sql) => /FROM action_requests WHERE exploration_id/.test(sql))).toBe(
      false,
    );
    const plan = database.all<{ detail: string }>(
      'EXPLAIN QUERY PLAN SELECT 1 FROM request_promises WHERE id = ? AND exploration_id = ?',
      'x',
      'y',
    );
    expect(plan.map((step) => step.detail).join(' ')).toMatch(/USING INDEX|PRIMARY KEY/);
  });

  it('come from requests made before the table, through the migration', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'chat-explorer-promises-')), 'test.db');
    const old = new DatabaseSync(path);
    const before = migrations.findIndex((migration) => migration.includes('request_promises'));
    for (const migration of migrations.slice(0, before)) old.exec(migration);
    const item = (id: string, original: object) => ({
      id,
      original,
      final: null,
      outcome: null,
      detail: null,
      resultId: null,
    });
    old.exec(`PRAGMA user_version = ${before};
      INSERT INTO explorations (id, created_at, updated_at) VALUES ('chat_0000000001', 1, 1);
      INSERT INTO forks (id, exploration_id, created_at, updated_at)
        VALUES ('fork_000000000a', 'chat_0000000001', 1, 1);`);
    old
      .prepare(
        `INSERT INTO action_requests (id, exploration_id, fork_id, requested_by, items, created_at,
           updated_at) VALUES ('req_1', 'chat_0000000001', 'fork_000000000a', 'fork', ?, 1, 1)`,
      )
      .run(
        JSON.stringify([
          item('i1', { kind: 'fork', forkId: 'fork_promised01' }),
          item('i2', { kind: 'note_group', groupId: 'grp0000001' }),
          item('i3', { kind: 'message', forkId: 'fork_promised01', text: 'Hi' }),
        ]),
      );
    old.close();
    const database = new Database(path);
    expect(database.all('SELECT * FROM request_promises ORDER BY id')).toEqual([
      {
        id: 'fork_promised01',
        exploration_id: 'chat_0000000001',
        kind: 'fork',
        request_id: 'req_1',
        item_id: 'i1',
      },
      {
        id: 'grp0000001',
        exploration_id: 'chat_0000000001',
        kind: 'group',
        request_id: 'req_1',
        item_id: 'i2',
      },
    ]);
    database.close();
  });
});

describe('the model', () => {
  it('is never covered by the Autonomous setting, whatever is ticked', () => {
    const { store, requests, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    store.setForkAutonomous(mainForkId, ['notes', 'board', 'messages', 'forks', 'fork_options']);
    for (const model of ['sonnet', 'opus'] as const) {
      expect(requests.request(mainForkId, 'fork', forkAction({ model })).status).toBe(
        'waiting for approval',
      );
      const change = requests.request(mainForkId, 'fork', {
        kind: 'fork_settings',
        forkId: child.id,
        changes: { model },
      });
      expect(change.status).toBe('waiting for approval');
    }
    // Following the chat's model again is a model change too.
    const back = requests.request(mainForkId, 'fork', {
      kind: 'fork_settings',
      forkId: child.id,
      changes: { model: null },
    });
    expect(back.status).toBe('waiting for approval');
    expect(store.fork(child.id).model).toBeNull();
  });
});

describe("the card's checkbox to allow an area without asking", () => {
  it('turns the area on for the fork only on Approve, and records it', () => {
    const { store, requests, mainForkId, answer } = setup();
    const child = store.forkAtAnswer(answer.id);
    const first = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: child.id,
      text: 'Go on.',
    });
    requests.decide(first.requestId, { decision: 'reject', allowAreas: ['messages'] });
    expect(store.fork(mainForkId).autonomous).toEqual([]);
    store.addRunnerAnswer(mainForkId, 'Asked again.');
    const second = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: child.id,
      text: 'Go on.',
    });
    const decided = requests.decide(second.requestId, {
      decision: 'approve',
      allowAreas: ['messages'],
    });
    expect(decided.allowedAreas).toEqual(['messages']);
    expect(store.fork(mainForkId).autonomous).toEqual(['messages']);
    expect(requests.takeOutcomes(mainForkId)).toContain(
      'The user also allowed messages to forks without asking in this fork',
    );
    // From now on, messages run without a card.
    expect(
      requests.request(mainForkId, 'fork', { kind: 'message', forkId: child.id, text: 'More.' })
        .status,
    ).toBe('done');
  });

  it('refuses an area no ticked item can be allowed for', () => {
    const { store, requests, mainForkId, explorationId } = setup();
    const coding = requests.request(mainForkId, 'fork', forkAction({ coding: true }));
    expect(() =>
      requests.decide(coding.requestId, { decision: 'approve', allowAreas: ['forks'] }),
    ).toThrow(/can allow without asking: forks/);
    const group = store.createNoteGroup(explorationId, {});
    requests.request(mainForkId, 'fork', {
      kind: 'notes',
      groupId: group.id,
      notes: [{ topic: 'A' }],
      sourceMessageId: null,
    });
    const card = requests.get(coding.requestId);
    expect(card.items).toHaveLength(2);
    expect(() =>
      requests.decide(card.id, {
        decision: 'approve',
        items: [
          { id: card.items[0]!.id, selected: true },
          { id: card.items[1]!.id, selected: false },
        ],
        allowAreas: ['notes'],
      }),
    ).toThrow(/can allow without asking: notes/);
    expect(requests.get(card.id).status).toBe('waiting');
    expect(store.fork(mainForkId).autonomous).toEqual([]);
  });
});

describe('saved card edits', () => {
  it('keep the ticks, edits, reason and areas, for every reader, until the card is decided', async () => {
    const { store, request: http } = createTestApp();
    const { mainForkId, explorationId, answer } = seedConversation(store);
    const child = store.forkAtAnswer(answer.id);
    const requests = new RequestStore(store);
    const { requestId } = requests.request(mainForkId, 'fork', forkAction());
    requests.request(mainForkId, 'fork', { kind: 'message', forkId: child.id, text: 'Go on.' });
    const [forkItem, messageItem] = requests.get(requestId).items;
    const original = forkItem!.original;
    const save = (json: object) =>
      http(`/api/requests/${requestId}/draft`, { method: 'PUT', json });
    const first = await save({
      items: [{ id: forkItem!.id, selected: true, action: { ...original, brief: 'First.' } }],
    });
    expect(first.status).toBe(200);
    // The last save wins, whole.
    await save({
      items: [
        { id: forkItem!.id, selected: true, action: { ...original, brief: 'Smaller.' } },
        { id: messageItem!.id, selected: false, action: messageItem!.original },
      ],
      reason: 'Maybe later',
      allowAreas: ['forks'],
    });
    // A reload, or another device, reads the same draft from the chat.
    const snapshot = await (await http(`/api/explorations/${explorationId}`)).json();
    const shown = snapshot.requests.find((each: { id: string }) => each.id === requestId);
    expect(shown.draft).toMatchObject({
      items: [
        { id: forkItem!.id, selected: true, action: { brief: 'Smaller.' } },
        { id: messageItem!.id, selected: false },
      ],
      reason: 'Maybe later',
      allowAreas: ['forks'],
    });
    expect(shown.items[0].original).toEqual(original);
    // Approve without items takes the saved draft's ticked items; the unticked one waits.
    const decided = requests.decide(requestId, { decision: 'approve' });
    expect(decided.items[0]?.final).toMatchObject({ brief: 'Smaller.' });
    expect(decided.items.map((item) => item.outcome)).toEqual(['done', null]);
    expect(decided.allowedAreas).toEqual(['forks']);
    requests.decide(requestId, {
      decision: 'reject',
      items: [{ id: messageItem!.id, selected: true }],
    });
    expect(requests.get(requestId).draft).toBeNull();
    expect((await save({ items: [] })).status).toBe(409);
  });

  it('keep the edits of the items still waiting after a decision, ticked again', () => {
    const { requests, mainForkId } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    const [first, second] = requests.get(a.requestId).items;
    const edit = (item: RequestItem, brief: string, selected: boolean) => ({
      id: item.id,
      selected,
      action: { ...item.original, brief } as RequestAction,
    });
    requests.saveDraft(a.requestId, {
      items: [edit(first!, 'Edited A.', true), edit(second!, 'Edited B.', false)],
      reason: 'Later',
      allowAreas: [],
    });

    const decided = requests.decide(a.requestId, {
      decision: 'approve',
      items: [{ id: a.itemId, selected: true, action: edit(first!, 'Edited A.', true).action }],
    });

    expect(decided.draft).toMatchObject({
      items: [{ id: b.itemId, selected: true, action: { brief: 'Edited B.' } }],
      reason: 'Later',
    });
    expect(decided.draft?.items).toHaveLength(1);
  });

  it('leave out, rather than refuse, the entries of items decided since the edit', () => {
    const { requests, mainForkId } = setup();
    const a = requests.request(mainForkId, 'fork', forkAction({ title: 'A' }));
    const b = requests.request(mainForkId, 'fork', forkAction({ title: 'B' }));
    requests.decide(a.requestId, { decision: 'reject', items: [{ id: a.itemId, selected: true }] });
    const items = requests.get(a.requestId).items;

    const saved = requests.saveDraft(a.requestId, {
      items: items.map((item) => ({ id: item.id, selected: true, action: item.original })),
      reason: '',
      allowAreas: [],
    });

    expect(saved.draft?.items.map((entry) => entry.id)).toEqual([b.itemId]);
  });

  it('refuses a draft that changes what an item is', () => {
    const { requests, mainForkId } = setup();
    const original = forkAction();
    const { requestId } = requests.request(mainForkId, 'fork', original);
    const itemId = requests.get(requestId).items[0]!.id;
    expect(() =>
      requests.saveDraft(requestId, {
        items: [{ id: itemId, selected: true, action: { ...original, forkId: 'fork_other00000' } }],
        reason: '',
        allowAreas: [],
      }),
    ).toThrow(/id/);
    expect(requests.get(requestId).draft).toBeNull();
  });
});

describe('requests on a fork or group a waiting card will create', () => {
  const pendingFork = () => {
    const context = setup();
    const fork = context.requests.request(context.mainForkId, 'terminal', forkAction());
    return { ...context, fork };
  };
  const moveInto = (forkId: string): RequestAction => ({
    kind: 'board',
    input: { action: 'move_fork', forkId, column: 'Garden' },
  });

  it('never run on their own under the Autonomous setting: they join the card', () => {
    const { store, requests, explorationId, mainForkId, fork } = pendingFork();
    store.addBoardColumn(explorationId, 'Garden');
    store.setForkAutonomous(mainForkId, ['board', 'messages', 'fork_options']);
    const move = requests.request(mainForkId, 'terminal', moveInto(fork.forkId!));
    const message = requests.request(mainForkId, 'terminal', {
      kind: 'message',
      forkId: fork.forkId!,
      text: 'Start with the schema.',
    });
    const rename = requests.request(mainForkId, 'terminal', {
      kind: 'fork_settings',
      forkId: fork.forkId!,
      changes: { title: 'Schema' },
    });
    for (const result of [move, message, rename]) {
      expect(result).toMatchObject({ status: 'waiting for approval', requestId: fork.requestId });
    }
    expect(requests.list(explorationId)).toHaveLength(1);
  });

  it('run after the fork when the card is approved', () => {
    const { store, requests, explorationId, mainForkId, fork } = pendingFork();
    store.addBoardColumn(explorationId, 'Garden');
    store.setForkAutonomous(mainForkId, ['board']);
    requests.request(mainForkId, 'terminal', moveInto(fork.forkId!));
    const decided = requests.decide(fork.requestId, { decision: 'approve' });
    expect(decided.items.map((item) => item.outcome)).toEqual(['done', 'done']);
    const garden = store.snapshot(explorationId).exploration.boardColumns[0]!;
    expect(store.fork(fork.forkId!).boardColumnId).toBe(garden.id);
  });

  it('go with the card when it is rejected', () => {
    const { store, requests, explorationId, mainForkId, fork } = pendingFork();
    store.addBoardColumn(explorationId, 'Garden');
    store.setForkAutonomous(mainForkId, ['board']);
    requests.request(mainForkId, 'terminal', moveInto(fork.forkId!));
    const decided = requests.decide(fork.requestId, { decision: 'reject' });
    expect(decided.items.map((item) => item.outcome)).toEqual(['rejected', 'rejected']);
    expect(store.snapshot(explorationId).forks).toHaveLength(1);
    expect(outcomeText(decided)).not.toContain('approved');
  });

  it('join the card of a note group, for notes added under the Autonomous setting', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const group = requests.request(mainForkId, 'fork', {
      kind: 'note_group',
      groupId: 'grp000pend',
      name: 'Ideas',
      checklist: false,
    });
    store.setForkAutonomous(mainForkId, ['notes']);
    const notes = requests.request(mainForkId, 'fork', {
      kind: 'notes',
      groupId: 'grp000pend',
      notes: [{ topic: 'Valkey' }],
      sourceMessageId: null,
    });
    expect(notes).toMatchObject({ status: 'waiting for approval', requestId: group.requestId });
    const rejected = requests.decide(group.requestId, { decision: 'reject' });
    expect(rejected.items.map((item) => item.outcome)).toEqual(['rejected', 'rejected']);
    expect(store.snapshot(explorationId).notes).toHaveLength(0);
  });

  it('add notes to the new group when its card is approved', () => {
    const { store, requests, explorationId, mainForkId } = setup();
    const group = requests.request(mainForkId, 'fork', {
      kind: 'note_group',
      groupId: 'grp000pend',
      name: 'Ideas',
      checklist: false,
    });
    store.setForkAutonomous(mainForkId, ['notes']);
    requests.request(mainForkId, 'fork', {
      kind: 'notes',
      groupId: 'grp000pend',
      notes: [{ topic: 'Valkey' }],
      sourceMessageId: null,
    });
    requests.decide(group.requestId, { decision: 'approve' });
    expect(store.snapshot(explorationId).notes.map((note) => note.topic)).toEqual(['Valkey']);
  });

  it('wait too for a fork over the hourly cap, which became a card', () => {
    const { requests, mainForkId, store } = setup();
    store.setForkAutonomous(mainForkId, ['forks', 'messages']);
    for (let index = 0; index < defaultAutonomousForksPerHour; index += 1) {
      expect(requests.request(mainForkId, 'fork', forkAction()).status).toBe('done');
    }
    const capped = requests.request(mainForkId, 'fork', forkAction());
    expect(capped.status).toBe('waiting for approval');
    const message = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: capped.forkId!,
      text: 'Hello',
    });
    expect(message).toMatchObject({ status: 'waiting for approval', requestId: capped.requestId });
  });

  it('are refused at once when the card that was to create the fork was rejected', () => {
    const { requests, mainForkId, fork } = pendingFork();
    requests.decide(fork.requestId, { decision: 'reject' });
    expect(() =>
      requests.request(mainForkId, 'terminal', {
        kind: 'message',
        forkId: fork.forkId!,
        text: 'Hello',
      }),
    ).toThrow(/never created/);
  });

  it("can't be approved before the card of another fork that creates their target", () => {
    const { store, requests, mainForkId, answer, fork } = pendingFork();
    const child = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(child.id, 'Child answer.');
    // A note in the child's conversation that moves the main fork's pending fork.
    const move = requests.request(child.id, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: fork.forkId!, column: null },
    });
    expect(move.requestId).not.toBe(fork.requestId);
    expect(() => requests.decide(move.requestId, { decision: 'approve' })).toThrow(
      new RegExp(`on request ${fork.requestId} first`),
    );
    requests.decide(fork.requestId, { decision: 'approve' });
    expect(requests.decide(move.requestId, { decision: 'approve' }).items[0]?.outcome).toBe('done');
    expect(store.fork(mainForkId).parentForkId).toBeNull();
  });
});

describe('the record of an autonomous run', () => {
  it("never says approved, and names the item's outcome", () => {
    const { store, requests, mainForkId } = setup();
    store.setForkAutonomous(mainForkId, ['notes']);
    const failed = requests.request(mainForkId, 'fork', {
      kind: 'note_category',
      groupId: store.createNoteGroup(store.fork(mainForkId).explorationId, { name: 'G' }).id,
      from: 'Missing',
      to: 'Other',
    });
    expect(failed.status).toBe('failed');
    const text = outcomeText(requests.get(failed.requestId));
    expect(text).toContain('run by the autonomous setting');
    expect(text).not.toContain('approved');
    expect(text).toContain('failed');
  });
});

describe('where a requested fork branches', () => {
  const withSideFork = () => {
    const context = setup();
    const side = context.store.forkAtAnswer(context.answer.id);
    context.store.addRunnerAnswer(side.id, 'Side answer one.');
    context.store.addRunnerAnswer(side.id, 'Side answer two.');
    const sidePath = context.store.readFork(side.id).messages;
    return { ...context, side, sidePath };
  };
  const forkItem = (request: ActionRequest) =>
    request.items[0]!.original as Extract<RequestAction, { kind: 'fork' }>;

  it('defaults to the fork that asked, at its newest message when the card is approved', () => {
    const { store, requests, mainForkId } = setup();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    expect(forkItem(requests.get(asked.requestId))).toMatchObject({
      parentForkId: mainForkId,
      baseMessageId: null,
    });
    // Claude's answer to the turn that asked comes after the request.
    const answer = store.addRunnerAnswer(mainForkId, 'Asked for the fork.');
    requests.decide(asked.requestId, { decision: 'approve' });
    const started = store.fork(asked.forkId!);
    expect(started).toMatchObject({ parentForkId: mainForkId, baseMessageId: answer.id });
  });

  it('fixes the newest message of another fork when Claude names that fork', () => {
    const { store, requests, mainForkId, side, sidePath } = withSideFork();
    const asked = requests.request(mainForkId, 'fork', forkAction({ parentForkId: side.id }));
    expect(forkItem(requests.get(asked.requestId)).baseMessageId).toBe(sidePath.at(-1)!.id);
    // A later answer in that fork doesn't move the branch point.
    store.addRunnerAnswer(side.id, 'Side answer three.');
    requests.decide(asked.requestId, { decision: 'approve' });
    const started = store.fork(asked.forkId!);
    expect(started).toMatchObject({ parentForkId: side.id, baseMessageId: sidePath.at(-1)!.id });
    const path = store.readFork(started.id).messages.map((message) => message.text);
    expect(path).toEqual([...sidePath.map((message) => message.text), 'Build the settings page.']);
  });

  it('starts after the message Claude names on that fork', () => {
    const { store, requests, mainForkId, side, sidePath } = withSideFork();
    const base = sidePath.at(-2)!;
    const asked = requests.request(
      mainForkId,
      'fork',
      forkAction({ parentForkId: side.id, baseMessageId: base.id }),
    );
    requests.decide(asked.requestId, { decision: 'approve' });
    expect(store.fork(asked.forkId!)).toMatchObject({
      parentForkId: side.id,
      baseMessageId: base.id,
    });
  });

  it('refuses a message off that fork, an unknown, archived or uncreated fork', () => {
    const context = withSideFork();
    const { store, requests, mainForkId, side, answer } = context;
    const other = store.forkAtAnswer(answer.id);
    const offPath = store.addRunnerAnswer(other.id, 'Only in the other fork.');
    const ask = (overrides: Partial<Extract<RequestAction, { kind: 'fork' }>>) => () =>
      requests.request(mainForkId, 'fork', forkAction(overrides));
    expect(ask({ parentForkId: side.id, baseMessageId: offPath.id })).toThrow(/not on the path/);
    expect(ask({ parentForkId: 'fork_unknown000' })).toThrow(/not found/);
    const elsewhere = setup();
    expect(ask({ parentForkId: elsewhere.mainForkId })).toThrow(/not found/);
    store.archiveFork(other.id);
    expect(ask({ parentForkId: other.id })).toThrow(/archived/);
    const pending = requests.request(mainForkId, 'fork', forkAction());
    expect(ask({ parentForkId: pending.forkId! })).toThrow(/waits for request/);
  });

  it('follows an edit of the branch point, and refuses one off the path', () => {
    const { store, requests, mainForkId, side, sidePath, answer } = withSideFork();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    const original = forkItem(requests.get(asked.requestId));
    const other = store.forkAtAnswer(answer.id);
    const offPath = store.addRunnerAnswer(other.id, 'Only in the other fork.');
    expect(() =>
      requests.saveDraft(asked.requestId, {
        items: [
          {
            id: asked.itemId,
            selected: true,
            action: { ...original, parentForkId: side.id, baseMessageId: offPath.id },
          },
        ],
        reason: '',
        allowAreas: [],
      }),
    ).toThrow(/not on the path/);
    const base = sidePath.at(-2)!;
    requests.decide(asked.requestId, {
      decision: 'approve',
      items: [
        {
          id: asked.itemId,
          selected: true,
          action: { ...original, parentForkId: side.id, baseMessageId: base.id },
        },
      ],
    });
    expect(store.fork(asked.forkId!)).toMatchObject({
      parentForkId: side.id,
      baseMessageId: base.id,
    });
  });

  it('keeps requests made before the branch point existed: the asking fork, newest message', () => {
    const { store, requests, mainForkId } = setup();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    // As stored before: no parentForkId or baseMessageId on the item.
    const row = store.database.get<{ items: string }>(
      'SELECT items FROM action_requests WHERE id = ?',
      asked.requestId,
    )!;
    const items = (JSON.parse(row.items) as RequestItem[]).map((item) => {
      const {
        parentForkId: _parent,
        baseMessageId: _base,
        ...rest
      } = item.original as Extract<RequestAction, { kind: 'fork' }>;
      return { ...item, original: rest };
    });
    store.database.run(
      'UPDATE action_requests SET items = ? WHERE id = ?',
      JSON.stringify(items),
      asked.requestId,
    );
    const answer = store.addRunnerAnswer(mainForkId, 'Asked.');
    requests.decide(asked.requestId, { decision: 'approve' });
    expect(store.fork(asked.forkId!)).toMatchObject({
      parentForkId: mainForkId,
      baseMessageId: answer.id,
    });
  });
});

describe('startFork', () => {
  it('starts a fork under any live fork, after a message on its path', () => {
    const { store, mainForkId, question, answer } = setup();
    const fork = store.startFork({
      forkId: newPrefixedId('fork'),
      parentForkId: mainForkId,
      baseMessageId: question.id,
      title: 'From the question',
      brief: 'Answer it differently.',
      awareness: 'aware',
      coding: false,
      model: null,
      network: { hosts: [], registries: [], credentials: [] },
    });
    expect(fork).toMatchObject({ parentForkId: mainForkId, baseMessageId: question.id });
    expect(store.readFork(fork.id).messages.map((message) => message.id)).not.toContain(answer.id);
  });
});

describe('review fixes', () => {
  const ask = (context: ReturnType<typeof setup>, text: string) => {
    context.store.submit(context.explorationId, context.mainForkId, text);
    context.store.deliverQueued(context.explorationId);
    return context.store.fork(context.mainForkId).tipMessageId!;
  };

  it('starts a fork under the asking fork after the answer of the turn that asked', () => {
    const context = setup();
    const { store, requests, mainForkId } = context;
    ask(context, 'Plan the schema work');
    const asked = requests.request(mainForkId, 'fork', forkAction());
    const answer = store.addRunnerAnswer(mainForkId, 'I asked for a fork.');
    // The user asks again, and the approval comes while that question waits for its answer.
    ask(context, 'Next question, not yet answered');
    requests.decide(asked.requestId, { decision: 'approve' });
    const path = store.readFork(asked.forkId!).messages;
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
    expect(path.map((message) => message.text)).not.toContain('Next question, not yet answered');
    expect(path.at(-2)?.role).toBe('assistant');
  });

  it('never starts an autonomous fork on the question its turn is still answering', () => {
    const context = setup();
    const { store, requests, mainForkId, answer } = context;
    store.setForkAutonomous(mainForkId, ['forks']);
    ask(context, 'Plan the schema work');
    const ran = requests.request(mainForkId, 'fork', forkAction());
    expect(ran.status).toBe('done');
    expect(store.fork(ran.resultId!).baseMessageId).toBe(answer.id);
  });

  it('approves the other items when an unticked fork item branches from an archived fork', () => {
    const { store, requests, mainForkId, answer } = setup();
    const side = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(side.id, 'Side answer.');
    const first = requests.request(mainForkId, 'fork', forkAction({ parentForkId: side.id }));
    const second = requests.request(mainForkId, 'fork', forkAction({ title: 'Second' }));
    store.archiveFork(side.id);
    const decided = requests.decide(first.requestId, {
      decision: 'approve',
      items: [
        { id: first.itemId, selected: false },
        { id: second.itemId, selected: true },
      ],
    });
    expect(decided.items.map((item) => item.outcome)).toEqual([null, 'done']);
  });

  it("rejects another fork's waiting item on a fork whose item was rejected", () => {
    const { store, requests, mainForkId, answer } = setup();
    const fork = requests.request(mainForkId, 'terminal', forkAction());
    const child = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(child.id, 'Child answer.');
    const move = requests.request(child.id, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: fork.forkId!, column: null },
    });

    requests.decide(fork.requestId, { decision: 'reject' });

    expect(requests.get(move.requestId)).toMatchObject({
      status: 'rejected',
      items: [{ outcome: 'rejected', detail: expect.stringContaining(fork.forkId!) }],
    });
  });

  it("keeps the reason saved on another fork's card when a Reject here rejects an item of it", () => {
    const { store, requests, mainForkId, answer } = setup();
    const fork = requests.request(mainForkId, 'terminal', forkAction());
    const child = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(child.id, 'Child answer.');
    const move = requests.request(child.id, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: fork.forkId!, column: null },
    });
    requests.request(child.id, 'fork', forkAction({ title: 'Other' }));
    requests.saveDraft(move.requestId, { items: [], reason: 'Typed on B', allowAreas: [] });

    requests.decide(fork.requestId, { decision: 'reject', reason: 'Not A' });

    expect(requests.get(move.requestId)).toMatchObject({
      status: 'waiting',
      reason: null,
      items: [{ outcome: 'rejected', reason: null }, { outcome: null }],
      draft: { reason: 'Typed on B' },
    });
  });

  it('refuses to approve an item on a fork whose item ran and failed', () => {
    const { store, requests, mainForkId, answer } = setup(capabilities);
    const fork = requests.request(mainForkId, 'terminal', forkAction());
    const child = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(child.id, 'Child answer.');
    const move = requests.request(child.id, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: fork.forkId!, column: null },
    });
    const original = requests.get(fork.requestId).items[0]!.original;
    requests.decide(fork.requestId, {
      decision: 'approve',
      items: [
        {
          id: fork.itemId,
          selected: true,
          action: { ...original, hosts: ['evil.org:443'] } as RequestAction,
        },
      ],
    });

    expect(() => requests.decide(move.requestId, { decision: 'approve' })).toThrow(
      /was never created/,
    );
  });

  it('says a parent fork waits for its card, rather than that its id is unknown', () => {
    const { requests, mainForkId } = setup();
    const pending = requests.request(mainForkId, 'fork', forkAction());
    expect(() =>
      requests.request(mainForkId, 'fork', forkAction({ parentForkId: pending.forkId! })),
    ).toThrow(new RegExp(`waits for request ${pending.requestId}`));
  });
});

describe('a fork under the asking fork, approved before that turn answers', () => {
  // The main fork is answering "Split the work": the runner holds it, mid-turn.
  const midTurn = () => {
    const context = setup();
    const { store, runs, explorationId, mainForkId } = context;
    store.submit(explorationId, mainForkId, 'Split the work');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    const [question] = runs.pendingInput(mainForkId, lease.leaseId);
    runs.startTurn(mainForkId, lease.leaseId);
    runDeferredOnTurnEnd(context.bus, context.requests);
    return { ...context, lease, question: question! };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  // The runner ends the turn, having answered the question.
  const endTurn = (context: ReturnType<typeof midTurn>) =>
    context.runs.finishTurn(context.mainForkId, context.lease.leaseId, context.question.id);

  it('starts when the turn ends, after its answer', async () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease, explorationId } = context;
    const asked = requests.request(mainForkId, 'fork', forkAction());
    const approved = requests.decide(asked.requestId, { decision: 'approve' });
    expect(approved).toMatchObject({ status: 'approved', deferred: true });
    expect(approved.items[0]?.outcome).toBeNull();
    expect(store.snapshot(explorationId).forks.map((fork) => fork.id)).not.toContain(asked.forkId);
    // Claude hears nothing yet: nothing has run.
    expect(requests.takeOutcomes(mainForkId)).toBeNull();
    const answer = runs.answer(mainForkId, lease.leaseId, 'Here are the parts.');
    await settle();
    // The answer alone doesn't end the turn.
    expect(requests.get(asked.requestId).deferred).toBe(true);
    endTurn(context);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
    expect(requests.get(asked.requestId)).toMatchObject({ deferred: false });
    expect(requests.get(asked.requestId).items[0]?.outcome).toBe('done');
    expect(requests.takeOutcomes(mainForkId)).toContain('done');
  });

  it('starts after the last part of an answer posted in parts', async () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease } = context;
    const asked = requests.request(mainForkId, 'fork', forkAction());
    requests.decide(asked.requestId, { decision: 'approve' });
    runs.answer(mainForkId, lease.leaseId, 'Part one of the plan.');
    await settle();
    expect(store.snapshot(store.fork(mainForkId).explorationId).forks).toHaveLength(1);
    const last = runs.answer(mainForkId, lease.leaseId, 'Part two of the plan.');
    endTurn(context);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(last.id);
  });

  it('starts an autonomous fork when the turn ends too, and says so to Claude', async () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease } = context;
    store.setForkAutonomous(mainForkId, ['forks']);
    const asked = requests.request(mainForkId, 'fork', forkAction());
    expect(asked).toMatchObject({ status: 'starts when this turn ends' });
    expect(asked.forkId).toMatch(/^fork_/);
    expect(requests.get(asked.requestId)).toMatchObject({
      decidedBy: 'autonomous',
      deferred: true,
    });
    const answer = runs.answer(mainForkId, lease.leaseId, 'Started a fork.');
    endTurn(context);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
    // The outcome reaches Claude at its next turn.
    expect(requests.takeOutcomes(mainForkId)).toContain('run by the autonomous setting');
  });

  // Each way a requested fork is let start, returning the new fork's id.
  const letStart: [string, (context: ReturnType<typeof midTurn>) => string][] = [
    [
      'approved on a card',
      ({ requests, mainForkId }) => {
        const { requestId, forkId } = requests.request(mainForkId, 'fork', forkAction());
        requests.decide(requestId, { decision: 'approve' });
        return forkId!;
      },
    ],
    [
      'run by the Autonomous setting',
      ({ store, requests, mainForkId }) => {
        store.setForkAutonomous(mainForkId, ['forks']);
        return requests.request(mainForkId, 'fork', forkAction()).forkId!;
      },
    ],
  ];

  it.each(letStart)(
    "stores the started fork's brief as the coordinator's, %s",
    async (_, start) => {
      const context = midTurn();
      const forkId = start(context);

      context.runs.answer(context.mainForkId, context.lease.leaseId, 'Started a fork.');
      endTurn(context);
      await settle();

      const brief = context.store
        .snapshot(context.explorationId)
        .messages.find((message) => message.forkId === forkId);
      expect(brief).toMatchObject({ content: 'Build the settings page.', sender: 'coordinator' });
    },
  );

  it('starts after the answer before when the turn is stopped or fails without answering', async () => {
    for (const end of ['stopped', 'failed'] as const) {
      const { store, runs, requests, mainForkId, lease, answer } = midTurn();
      const asked = requests.request(mainForkId, 'fork', forkAction());
      requests.decide(asked.requestId, { decision: 'approve' });
      if (end === 'stopped') runs.stopped(mainForkId, lease.leaseId, null);
      else runs.fail(mainForkId, lease.leaseId, 'The engine died.');
      await settle();
      expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
    }
  });

  it('starts at the daemon start a card a restart held up', () => {
    const { store, requests, mainForkId, answer } = midTurn();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    requests.decide(asked.requestId, { decision: 'approve' });
    // The daemon went down mid-turn; the turn is over when it comes back.
    store.database.run(
      "UPDATE fork_runs SET lease_id = NULL, status = 'idle' WHERE fork_id = ?",
      mainForkId,
    );
    new RequestStore(store).runDeferred();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
  });

  it('runs the items of the card on the new fork after it, and holds other cards on it', async () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease, explorationId } = context;
    store.addBoardColumn(explorationId, 'Garden');
    const asked = requests.request(mainForkId, 'fork', forkAction());
    requests.request(mainForkId, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: asked.forkId!, column: 'Garden' },
    });
    requests.decide(asked.requestId, { decision: 'approve' });
    // A later request on the waiting fork gets its own card, which waits for the fork.
    const later = requests.request(mainForkId, 'fork', {
      kind: 'message',
      forkId: asked.forkId!,
      text: 'Hello',
    });
    expect(later.requestId).not.toBe(asked.requestId);
    expect(() => requests.decide(later.requestId, { decision: 'approve' })).toThrow(
      /starts when the turn that asked for it ends/,
    );
    runs.answer(mainForkId, lease.leaseId, 'Done asking.');
    endTurn(context);
    await settle();
    expect(requests.get(asked.requestId).items.map((item) => item.outcome)).toEqual([
      'done',
      'done',
    ]);
    const garden = store.snapshot(explorationId).exploration.boardColumns[0]!;
    expect(store.fork(asked.forkId!).boardColumnId).toBe(garden.id);
    expect(requests.decide(later.requestId, { decision: 'approve' }).items[0]?.outcome).toBe(
      'done',
    );
  });

  it('never waits for a fork under another fork, at a set message, or once the turn ended', () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease, answer } = context;
    const side = store.forkAtAnswer(answer.id);
    store.addRunnerAnswer(side.id, 'Side answer.');
    const other = requests.request(mainForkId, 'fork', forkAction({ parentForkId: side.id }));
    expect(requests.decide(other.requestId, { decision: 'approve' }).deferred).toBe(false);
    store.addRunnerAnswer(mainForkId, 'An answer part.');
    const set = requests.request(mainForkId, 'fork', forkAction({ baseMessageId: answer.id }));
    expect(requests.decide(set.requestId, { decision: 'approve' }).deferred).toBe(false);
    runs.answer(mainForkId, lease.leaseId, 'Answered.');
    endTurn(context);
    const after = requests.request(mainForkId, 'fork', forkAction());
    expect(requests.decide(after.requestId, { decision: 'approve' }).deferred).toBe(false);
  });

  it('undoes a card that fails half way, says so on it, and goes on with the others', async () => {
    const context = midTurn();
    const { store, runs, requests, mainForkId, lease, explorationId } = context;
    store.addBoardColumn(explorationId, 'Garden');
    const broken = requests.request(mainForkId, 'fork', forkAction({ title: 'Broken' }));
    requests.request(mainForkId, 'fork', {
      kind: 'board',
      input: { action: 'move_fork', forkId: broken.forkId!, column: 'Garden' },
    });
    requests.decide(broken.requestId, { decision: 'approve' });
    store.addRunnerAnswer(mainForkId, 'Asked.');
    const fine = requests.request(mainForkId, 'fork', forkAction({ title: 'Fine' }));
    requests.decide(fine.requestId, { decision: 'approve' });
    // The board move throws something unexpected, after the fork was made.
    const arrange = store.arrangeBoard.bind(store);
    store.arrangeBoard = () => {
      throw new Error('disk full');
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      runs.answer(mainForkId, lease.leaseId, 'Answered.');
      endTurn(context);
      await settle();
    } finally {
      store.arrangeBoard = arrange;
      logged.mockRestore();
    }
    const card = requests.get(broken.requestId);
    expect(card.deferred).toBe(false);
    expect(card.items.map((item) => item.outcome)).toEqual(['failed', 'failed']);
    expect(card.items[0]?.detail).toContain('disk full');
    // Nothing of it stayed: the fork made before the failure is undone.
    expect(store.snapshot(explorationId).forks.map((fork) => fork.id)).not.toContain(broken.forkId);
    expect(store.fork(fine.forkId!).summary).toBe('Fine');
  });

  it('waits for a terminal turn the same way, until its answer is saved', async () => {
    const context = setup();
    const { store, runs, requests, explorationId, mainForkId } = context;
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    store.submit(explorationId, mainForkId, 'Split the work');
    runs.claimForShim(explorationId, 'shim-a');
    runDeferredOnTurnEnd(context.bus, requests);
    const question = store.fork(mainForkId).tipMessageId!;
    const asked = requests.request(mainForkId, 'terminal', forkAction());
    expect(requests.decide(asked.requestId, { decision: 'approve' }).deferred).toBe(true);
    const answer = store.addAssistantMessage({
      shimId: 'shim-a',
      forkId: mainForkId,
      inReplyTo: question,
      content: 'Here are the parts.',
    });
    runs.finishShimTurn(mainForkId, 'shim-a', question, answer.id);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
  });
});

describe("a fork requested in a chat's first turn", () => {
  // A new chat: the user's first message, which the runner is answering, mid-turn.
  const firstTurn = () => {
    const context = createTestStore();
    const { store, runs, bus } = context;
    const { exploration, mainFork } = store.createExploration({
      title: 'New',
      messages: [{ role: 'user', content: 'Split the work' }],
    });
    const requests = new RequestStore(store);
    runDeferredOnTurnEnd(bus, requests);
    const lease = runs.claim(mainFork.id, 'runner-a')!;
    const [question] = runs.pendingInput(mainFork.id, lease.leaseId);
    runs.startTurn(mainFork.id, lease.leaseId);
    return {
      ...context,
      requests,
      explorationId: exploration.id,
      mainForkId: mainFork.id,
      lease,
      question: question!,
    };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('waits for the first answer like any turn, and starts after it', async () => {
    const { store, runs, requests, mainForkId, lease, question } = firstTurn();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    expect(requests.decide(asked.requestId, { decision: 'approve' }).deferred).toBe(true);
    const answer = runs.answer(mainForkId, lease.leaseId, 'Here are the parts.');
    runs.finishTurn(mainForkId, lease.leaseId, question.id);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
  });

  it('is held under the Autonomous setting while the first turn runs', async () => {
    const { store, runs, requests, mainForkId, lease, question } = firstTurn();
    store.setForkAutonomous(mainForkId, ['forks']);
    const asked = requests.request(mainForkId, 'fork', forkAction());
    expect(asked.status).toBe('starts when this turn ends');
    const answer = runs.answer(mainForkId, lease.leaseId, 'Started a fork.');
    runs.finishTurn(mainForkId, lease.leaseId, question.id);
    await settle();
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
  });

  it("can't be approved, or started by Autonomous, once the first turn ended unanswered", () => {
    const { store, runs, requests, mainForkId, lease, explorationId } = firstTurn();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    runs.stopped(mainForkId, lease.leaseId, null);
    expect(() => requests.decide(asked.requestId, { decision: 'approve' })).toThrow(
      /hasn't answered in this fork yet/,
    );
    expect(requests.get(asked.requestId).status).toBe('waiting');
    store.setForkAutonomous(mainForkId, ['forks']);
    const autonomous = requests.request(mainForkId, 'fork', forkAction());
    expect(autonomous.status).toBe('waiting for approval');
    expect(store.snapshot(explorationId).forks).toHaveLength(1);
  });

  it('fails a held card whose first turn ends unanswered, saying to ask again', async () => {
    for (const end of ['stopped', 'failed'] as const) {
      const { store, runs, requests, mainForkId, lease, explorationId } = firstTurn();
      const asked = requests.request(mainForkId, 'fork', forkAction());
      requests.decide(asked.requestId, { decision: 'approve' });
      if (end === 'stopped') runs.stopped(mainForkId, lease.leaseId, null);
      else runs.fail(mainForkId, lease.leaseId, 'The engine died.');
      await settle();
      const card = requests.get(asked.requestId);
      expect(card.deferred).toBe(false);
      expect(card.items[0]).toMatchObject({ outcome: 'failed' });
      expect(card.items[0]?.detail).toMatch(/ended without an answer.*Ask for it again/);
      expect(store.snapshot(explorationId).forks).toHaveLength(1);
    }
  });

  it('starts after the question when the user picks it on the card', () => {
    const { store, runs, requests, mainForkId, lease, question } = firstTurn();
    const asked = requests.request(mainForkId, 'fork', forkAction());
    runs.stopped(mainForkId, lease.leaseId, null);
    const { original } = requests.get(asked.requestId).items[0]!;
    requests.decide(asked.requestId, {
      decision: 'approve',
      items: [
        {
          id: asked.itemId,
          selected: true,
          action: { ...original, baseMessageId: question.id } as RequestAction,
        },
      ],
    });
    expect(store.fork(asked.forkId!).baseMessageId).toBe(question.id);
  });
});

describe('a fork asked for in a first turn that ended unanswered', () => {
  it('can be approved once a later turn answers, and starts after that answer', () => {
    const context = createTestStore();
    const { store, runs } = context;
    const { exploration, mainFork } = store.createExploration({
      title: 'New',
      messages: [{ role: 'user', content: 'Split the work' }],
    });
    const requests = new RequestStore(store);
    const first = runs.claim(mainFork.id, 'runner-a')!;
    runs.pendingInput(mainFork.id, first.leaseId);
    runs.startTurn(mainFork.id, first.leaseId);
    const asked = requests.request(mainFork.id, 'fork', forkAction());
    runs.stopped(mainFork.id, first.leaseId, null);
    expect(() => requests.decide(asked.requestId, { decision: 'approve' })).toThrow(
      /Approve it once the answer is there/,
    );
    // The owner asks again, and the second turn answers.
    store.submit(exploration.id, mainFork.id, 'Try again');
    const second = runs.claim(mainFork.id, 'runner-a')!;
    const [question] = runs.pendingInput(mainFork.id, second.leaseId);
    runs.startTurn(mainFork.id, second.leaseId);
    const answer = runs.answer(mainFork.id, second.leaseId, 'Here are the parts.');
    runs.finishTurn(mainFork.id, second.leaseId, question!.id);
    requests.decide(asked.requestId, { decision: 'approve' });
    expect(store.fork(asked.forkId!).baseMessageId).toBe(answer.id);
  });
});

describe('where a board request found the board', () => {
  // Columns System and Later; forks one and two in Later, three in Ungrouped.
  function board() {
    const context = setup();
    const { store, explorationId, answer } = context;
    store.addBoardColumn(explorationId, 'System');
    store.addBoardColumn(explorationId, 'Later');
    const [system, later] = store.snapshot(explorationId).exploration.boardColumns;
    const [one, two, three] = [1, 2, 3].map(() => store.forkAtAnswer(answer.id));
    store.moveFork(one!.id, later!.id, null);
    store.moveFork(two!.id, later!.id, one!.id);
    return { ...context, system: system!, later: later!, one: one!, two: two!, three: three! };
  }
  type Board = ReturnType<typeof board>;
  const recorded = (context: Board, input: ArrangeBoardInput) => {
    const { requestId, itemId } = context.requests.request(context.mainForkId, 'fork', {
      kind: 'board',
      input,
    });
    return context.requests.get(requestId).items.find((item) => item.id === itemId)!.before;
  };

  it.each<[string, (context: Board) => ArrangeBoardInput, (context: Board) => BoardBefore]>([
    [
      'the column and place of a moved fork',
      ({ two }) => ({ action: 'move_fork', forkId: two.id, column: 'System' }),
      ({ two, later }) => ({ action: 'move_fork', forkId: two.id, column: later, place: 2 }),
    ],
    [
      'Ungrouped for a fork with no column',
      ({ three, system }) => ({ action: 'move_fork', forkId: three.id, column: system.id }),
      ({ three }) => ({ action: 'move_fork', forkId: three.id, column: null, place: 1 }),
    ],
    [
      'the forks a deleted column holds',
      () => ({ action: 'delete_column', column: 'Later' }),
      ({ later, one, two }) => ({
        action: 'delete_column',
        column: later,
        forkIds: [one.id, two.id],
      }),
    ],
    [
      'the old name of a renamed column',
      ({ later }) => ({ action: 'rename_column', column: later.id, name: 'Postponed' }),
      ({ later }) => ({ action: 'rename_column', column: later }),
    ],
    [
      'the old place of a moved column',
      () => ({ action: 'move_column', column: 'Later', afterColumn: null }),
      ({ later }) => ({ action: 'move_column', column: later, place: 2 }),
    ],
  ])('records %s when the agent asks', (_what, input, expected) => {
    const context = board();

    const before = recorded(context, input(context));

    expect(before).toEqual(expected(context));
  });

  it("leaves archived forks out of a fork's place, as the board does", () => {
    const context = board();
    context.store.archiveFork(context.one.id);

    const before = recorded(context, { action: 'move_fork', forkId: context.two.id, column: null });

    expect(before).toMatchObject({ column: context.later, place: 1 });
  });

  it('records where the fork was when the Autonomous setting runs the move at once', () => {
    const context = board();
    context.store.setForkAutonomous(context.mainForkId, ['board']);

    const before = recorded(context, { action: 'move_fork', forkId: context.two.id, column: null });

    expect(before).toEqual({
      action: 'move_fork',
      forkId: context.two.id,
      column: context.later,
      place: 2,
    });
    expect(context.store.fork(context.two.id).boardColumnId).toBeNull();
  });

  // A fork with no column, the column System, and an arrange_board call that tries to say where
  // the fork was.
  function forgedAsk() {
    const context = createTestApp();
    const { mainForkId, explorationId, answer } = seedConversation(context.store);
    context.store.addBoardColumn(explorationId, 'System');
    const child = context.store.forkAtAnswer(answer.id);
    const requests = new RequestStore(context.store);
    const forged = { action: 'move_fork', forkId: child.id, column: null, place: 9 };
    const recorded = { action: 'move_fork', forkId: child.id, column: null, place: 1 };
    const ask = () =>
      requests.request(
        mainForkId,
        'fork',
        actionFromTool('arrange_board', {
          action: 'move_fork',
          forkId: child.id,
          column: 'System',
          before: forged,
        }),
      );
    return { ...context, requests, forged, recorded, ask };
  }

  it("records the board itself, whatever the agent's input says about it", () => {
    const { requests, recorded, ask } = forgedAsk();

    const { requestId } = ask();

    expect(requests.get(requestId).items[0]!.before).toEqual(recorded);
  });

  it('keeps what the daemon recorded through an edit on the card and its approval', async () => {
    const { requests, request: http, forged, recorded, ask } = forgedAsk();
    const { requestId } = ask();
    const [item] = requests.get(requestId).items;
    const original = item!.original as Extract<RequestAction, { kind: 'board' }>;
    const edit = {
      id: item!.id,
      selected: true,
      before: forged,
      action: { ...original, before: forged, input: { ...original.input, before: forged } },
    };

    await http(`/api/requests/${requestId}/draft`, { method: 'PUT', json: { items: [edit] } });
    const drafted = requests.get(requestId);
    await http(`/api/requests/${requestId}/decide`, {
      method: 'POST',
      json: { decision: 'approve', items: [edit] },
    });

    expect(drafted).toMatchObject({
      items: [{ before: recorded }],
      draft: { items: [{ id: item!.id }] },
    });
    expect(requests.get(requestId).items).toMatchObject([{ outcome: 'done', before: recorded }]);
  });
});
