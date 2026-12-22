import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRunContext, historyBudget } from '../src/store/run-context.js';
import { StartingBriefs } from '../src/store/starting-brief.js';
import { createTestStore } from './helpers.js';

const withBrief = (answer: string, brief: string) => `${answer}\n\n<brief>\n${brief}\n</brief>`;
const hourMs = 60 * 60_000;

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

// A parent of two exchanges: the first answer brings a Brief, the second may or may not.
function parentWithBrief(options: { secondBrief?: string } = {}) {
  const context = createTestStore();
  const { store } = context;
  const { exploration, mainFork } = store.createExploration({
    title: 'Parent',
    messages: [{ role: 'user', content: 'First question' }],
  });
  const explorationId = exploration.id;
  const first = store.addRunnerAnswer(mainFork.id, withBrief('First answer', 'Brief after one'));
  store.submit(explorationId, mainFork.id, 'Second question');
  store.deliverQueued(explorationId);
  const second = store.addRunnerAnswer(
    mainFork.id,
    options.secondBrief ? withBrief('Second answer', options.secondBrief) : 'Second answer',
  );
  return { ...context, explorationId, parentId: mainFork.id, first, second };
}

function childAt(
  context: ReturnType<typeof parentWithBrief>,
  messageId: string,
  question = 'Child question',
) {
  const child = context.store.forkAtAnswer(messageId);
  context.store.submit(context.explorationId, child.id, question);
  context.store.deliverQueued(context.explorationId);
  const pending = context.store.readFork(child.id).messages.at(-1)!;
  return { childId: child.id, pendingIds: new Set([pending.id]) };
}

describe("a child's first session", () => {
  it("starts from the parent's Brief and the last exchange, not the parent's history", async () => {
    const context = parentWithBrief({ secondBrief: 'Brief after two' });
    const { store, runs, bus, parentId, second } = context;
    const { childId, pendingIds } = childAt(context, second.id);
    const startingBrief = await new StartingBriefs(store, runs, bus).asOf(parentId, second.id);
    expect(startingBrief).toMatchObject({ rule: 'covered', text: 'Brief after two' });
    const { history } = buildRunContext(store, childId, {
      resume: false,
      pendingIds,
      startingBrief,
    });
    expect(history).toContain(
      "The parent fork's Brief, as of the point this fork branched from:\n<parent-brief>\nBrief after two\n</parent-brief>",
    );
    expect(history).toContain("The parent's last exchange before this fork started:");
    expect(history).toContain('Second question');
    expect(history).toContain('Second answer');
    expect(history).not.toContain('First question');
    expect(history).not.toContain('First answer');
    expect(history).not.toContain('Child question');
    expect(history).toContain(
      'This fork has no Brief of its own yet: end your first reply with a <brief> block.',
    );
    expect(history).toMatch(/2 earlier messages are summed up by the Brief or left out/);
    expect(console.info).toHaveBeenCalledWith(expect.stringMatching(/: covered, 2 of 4 messages/));
  });

  it("brings the parent's messages after a Brief that ends before the point, when it's cold", async () => {
    const context = parentWithBrief();
    const { store, runs, bus, explorationId, parentId } = context;
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    const { childId, pendingIds } = childAt(context, third.id);
    const startingBrief = await new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    expect(startingBrief).toMatchObject({ rule: 'with-gap', text: 'Brief after one' });
    expect(runs.hasBriefAsk(parentId)).toBe(false);
    const { history } = buildRunContext(store, childId, {
      resume: false,
      pendingIds,
      startingBrief,
    });
    expect(history).toContain(
      "The parent's messages after that Brief, up to where this fork started:",
    );
    for (const text of ['Second question', 'Second answer', 'Third question', 'Third answer']) {
      expect(history).toContain(text);
    }
    expect(history).not.toContain('First question');
  });

  it('asks a warm parent for its Brief first, and starts from the Brief it gets', async () => {
    const context = parentWithBrief();
    const { store, runs, bus, clock, explorationId, parentId, second } = context;
    // The parent's engine made a request a minute ago, on a cache that lasts an hour.
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const earlier = runs.claim(parentId, 'runner-a')!;
    runs.recordSession(parentId, earlier.leaseId, 'session-1');
    runs.recordUsage(parentId, earlier.leaseId, {
      model: 'claude-opus-5-5',
      contextTokens: 50_000,
      contextWindow: null,
      cacheLifetimeMs: hourMs,
    });
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    runs.finishTurn(parentId, earlier.leaseId, third.id, { askedBrief: true });
    runs.release(parentId, earlier.leaseId);
    clock.now += 60_000;
    void second;

    const { childId, pendingIds } = childAt(context, third.id);
    const search = new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    expect(runs.hasBriefAsk(parentId)).toBe(true);
    // The runner puts the ask to the parent's engine, which replies with only its Brief.
    const lease = runs.claim(parentId, 'runner-a')!;
    const ask = runs.takeBriefAsk(parentId, lease.leaseId)!;
    runs.finalAnswer(
      parentId,
      lease.leaseId,
      '<brief>\nBrief after three\n</brief>',
      ask.seenUpTo,
      {
        briefOnly: true,
      },
    );
    runs.finishTurn(parentId, lease.leaseId, ask.seenUpTo, { askedBrief: true });

    const startingBrief = await search;
    expect(startingBrief).toMatchObject({ rule: 'asked', text: 'Brief after three' });
    const { history } = buildRunContext(store, childId, {
      resume: false,
      pendingIds,
      startingBrief,
    });
    expect(history).toContain('Brief after three');
    expect(history).toContain("The parent's last exchange before this fork started:");
    expect(history).not.toContain('Second question');
  });

  it("doesn't ask a parent whose cache ran out", async () => {
    const context = parentWithBrief();
    const { store, runs, bus, clock, explorationId, parentId } = context;
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const lease = runs.claim(parentId, 'runner-a')!;
    runs.recordSession(parentId, lease.leaseId, 'session-1');
    runs.recordUsage(parentId, lease.leaseId, {
      model: 'claude-opus-5-5',
      contextTokens: 50_000,
      contextWindow: null,
    });
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    runs.finishTurn(parentId, lease.leaseId, third.id, { askedBrief: true });
    runs.release(parentId, lease.leaseId);
    // No lifetime reported: the five-minute default has passed.
    clock.now += 6 * 60_000;
    const startingBrief = await new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    expect(startingBrief).toMatchObject({ rule: 'with-gap' });
    expect(runs.hasBriefAsk(parentId)).toBe(false);
  });

  it('uses no Brief whose cover is after the point, but one remembered for that point', async () => {
    const context = parentWithBrief();
    const { store, runs, bus, parentId, first, explorationId } = context;
    const briefs = new StartingBriefs(store, runs, bus);
    expect(await briefs.asOf(parentId, first.id)).toMatchObject({ rule: 'covered' });
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    store.addRunnerAnswer(parentId, withBrief('Third answer', 'Brief after three'));

    expect(await new StartingBriefs(store, runs, bus).asOf(parentId, first.id)).toBeNull();
    expect(await briefs.asOf(parentId, first.id)).toMatchObject({
      rule: 'remembered',
      text: 'Brief after one',
    });
  });

  it("falls back to the parent's newest messages within the budget, keeping its own first one", () => {
    const context = parentWithBrief();
    const { store, explorationId, second } = context;
    const { childId } = childAt(context, second.id, 'The task of this fork');
    // Too long to fit next to the newer messages, so the older ones are left out from here.
    store.addRunnerAnswer(childId, 'x'.repeat(historyBudget));
    store.submit(explorationId, childId, 'Follow-up');
    store.deliverQueued(explorationId);
    store.addRunnerAnswer(childId, 'Newest answer');
    const { history } = buildRunContext(store, childId, {
      resume: false,
      pendingIds: new Set(),
      startingBrief: null,
    });
    expect(history).not.toContain('<parent-brief>');
    expect(history).toContain('The task of this fork');
    expect(history).toContain('Newest answer');
    expect(history).toContain('Follow-up');
    // The parent's latest answer shows only in the digest of the other forks.
    expect(history).not.toContain('role="assistant">\nSecond answer');
    expect(history).not.toContain('x'.repeat(100));
    expect(history).toMatch(/5 earlier messages are left out; read them with read_fork/);
  });
});

describe("a fork's own new session", () => {
  it('starts from its own Brief, the messages after it and its first message', () => {
    const context = parentWithBrief({ secondBrief: 'Brief after two' });
    const { store, explorationId, parentId } = context;
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    store.submit(explorationId, parentId, 'Fourth question');
    store.deliverQueued(explorationId);
    const pending = store.readFork(parentId).messages.at(-1)!;
    const { history } = buildRunContext(store, parentId, {
      resume: false,
      pendingIds: new Set([pending.id]),
    });
    expect(history).toContain(
      "This fork's Brief, as you wrote it last:\n<fork-brief>\nBrief after two\n</fork-brief>",
    );
    expect(history).toContain("This fork's first message:");
    expect(history).toContain('First question');
    expect(history).not.toContain('First answer');
    expect(history).toContain('Second answer');
    expect(history).toContain(third.content);
    expect(history).not.toContain('Fourth question');
    expect(history).not.toContain('has no Brief of its own yet');
    expect(console.info).toHaveBeenCalledWith(expect.stringMatching(/: own-brief/));
  });
});

describe('waiting for a warm parent to write its Brief', () => {
  // A parent whose engine answered a third question a minute ago, on a cache that lasts an hour,
  // and still runs: its lease is held, and the run is idle between turns.
  function warmParent() {
    const context = parentWithBrief();
    const { store, runs, clock, explorationId, parentId } = context;
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const lease = runs.claim(parentId, 'runner-a')!;
    runs.recordSession(parentId, lease.leaseId, 'session-1');
    runs.recordUsage(parentId, lease.leaseId, {
      model: 'claude-opus-5-5',
      contextTokens: 50_000,
      contextWindow: null,
      cacheLifetimeMs: hourMs,
    });
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    runs.finishTurn(parentId, lease.leaseId, third.id, { askedBrief: true });
    clock.now += 60_000;
    return { ...context, third, lease };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('keeps waiting while the engine has taken the ask but not started its turn', async () => {
    const { store, runs, bus, parentId, third, lease } = warmParent();
    const search = new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    const ask = runs.takeBriefAsk(parentId, lease.leaseId)!;
    // Any event of any chat makes the wait check again.
    bus.publish('chat_elsewhere', { type: 'messages.read', messageIds: [], readAt: null });
    await tick();
    runs.startTurn(parentId, lease.leaseId);
    runs.finalAnswer(parentId, lease.leaseId, '<brief>\nFresh\n</brief>', ask.seenUpTo, {
      briefOnly: true,
    });
    runs.finishTurn(parentId, lease.leaseId, ask.seenUpTo, { askedBrief: true });
    expect(await search).toMatchObject({ rule: 'asked', text: 'Fresh' });
  });

  it('goes ahead with the gap when the ask is never answered, and withdraws it', async () => {
    const { store, runs, bus, parentId, third } = warmParent();
    const startingBrief = await new StartingBriefs(store, runs, bus, 20).asOf(parentId, third.id);
    expect(startingBrief).toMatchObject({ rule: 'with-gap', text: 'Brief after one' });
    expect(runs.hasBriefAsk(parentId)).toBe(false);
  });

  it('never asks a parent that is answering', async () => {
    const { store, runs, bus, explorationId, parentId, third, lease } = warmParent();
    store.submit(explorationId, parentId, 'Fourth question');
    runs.startTurn(parentId, lease.leaseId);
    const ask = vi.spyOn(runs, 'askForBrief');
    // The child branched at the third answer, which is still the parent's newest message.
    const startingBrief = await new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    expect(startingBrief).toMatchObject({ rule: 'with-gap' });
    expect(ask).not.toHaveBeenCalled();
    expect(runs.hasBriefAsk(parentId)).toBe(false);
  });

  it('never asks a parent the terminal answers', async () => {
    const { store, runs, bus, explorationId, parentId, third, lease } = warmParent();
    runs.release(parentId, lease.leaseId);
    store.attach({ explorationId, shimId: 'shim-a', sessionId: 'session-a', takeover: false });
    const startingBrief = await new StartingBriefs(store, runs, bus).asOf(parentId, third.id);
    expect(startingBrief).toMatchObject({ rule: 'with-gap' });
    expect(runs.hasBriefAsk(parentId)).toBe(false);
  });

  it('shares one search and one ask between children of the same point', async () => {
    const { store, runs, bus, parentId, third, lease } = warmParent();
    const ask = vi.spyOn(runs, 'askForBrief');
    const briefs = new StartingBriefs(store, runs, bus);
    const first = briefs.asOf(parentId, third.id);
    const second = briefs.asOf(parentId, third.id);
    const taken = runs.takeBriefAsk(parentId, lease.leaseId)!;
    runs.startTurn(parentId, lease.leaseId);
    runs.finalAnswer(parentId, lease.leaseId, '<brief>\nShared\n</brief>', taken.seenUpTo, {
      briefOnly: true,
    });
    runs.finishTurn(parentId, lease.leaseId, taken.seenUpTo, { askedBrief: true });
    expect(await first).toMatchObject({ rule: 'asked', text: 'Shared' });
    expect(await second).toEqual(await first);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for a caller that went away, and tells the page while it waits', async () => {
    const { store, runs, bus, parentId, third } = warmParent();
    const waiting = vi.fn();
    const abort = new AbortController();
    const search = new StartingBriefs(store, runs, bus, 20).asOf(parentId, third.id, {
      signal: abort.signal,
      onWait: waiting,
    });
    expect(waiting).toHaveBeenCalledTimes(1);
    abort.abort();
    expect(await search).toBeNull();
  });
});

describe('children waiting on one search', () => {
  function warmParent() {
    const context = parentWithBrief();
    const { store, runs, clock, explorationId, parentId } = context;
    store.submit(explorationId, parentId, 'Third question');
    store.deliverQueued(explorationId);
    const lease = runs.claim(parentId, 'runner-a')!;
    runs.recordSession(parentId, lease.leaseId, 'session-1');
    runs.recordUsage(parentId, lease.leaseId, {
      model: 'claude-opus-5-5',
      contextTokens: 50_000,
      contextWindow: null,
      cacheLifetimeMs: hourMs,
    });
    const third = store.addRunnerAnswer(parentId, 'Third answer');
    runs.finishTurn(parentId, lease.leaseId, third.id, { askedBrief: true });
    clock.now += 60_000;
    return { ...context, third };
  }

  it('shows the wait on the page of every child, also one that joins later', async () => {
    const { store, runs, bus, parentId, third } = warmParent();
    const briefs = new StartingBriefs(store, runs, bus, 20);
    const firstWaits = vi.fn();
    const laterWaits = vi.fn();
    const first = briefs.asOf(parentId, third.id, { onWait: firstWaits });
    const later = briefs.asOf(parentId, third.id, { onWait: laterWaits });
    await Promise.all([first, later]);
    expect(firstWaits).toHaveBeenCalledTimes(1);
    expect(laterWaits).toHaveBeenCalledTimes(1);
  });

  it('withdraws the ask at once when every child waiting for it went away', async () => {
    const { store, runs, bus, parentId, third } = warmParent();
    const briefs = new StartingBriefs(store, runs, bus);
    const leaving = [new AbortController(), new AbortController()];
    const searches = leaving.map((controller) =>
      briefs.asOf(parentId, third.id, { signal: controller.signal }),
    );
    expect(runs.hasBriefAsk(parentId)).toBe(true);
    leaving[0]!.abort();
    await searches[0];
    expect(runs.hasBriefAsk(parentId)).toBe(true);
    leaving[1]!.abort();
    await searches[1];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs.hasBriefAsk(parentId)).toBe(false);
  });
});
