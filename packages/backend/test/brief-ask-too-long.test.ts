import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestStore, seedConversation } from './helpers.js';

const block = (length: number) => `<brief>\n${'x'.repeat(length)}\n</brief>`;

afterEach(() => {
  vi.restoreAllMocks();
});

// A fork the runner answered, asked by the reader for a fresh Brief, which its engine replies to.
function askedFork() {
  const context = createTestStore();
  const { store, runs } = context;
  const { explorationId, mainForkId } = seedConversation(store);
  store.submit(explorationId, mainForkId, 'A question');
  const lease = runs.claim(mainForkId, 'runner-a')!;
  runs.recordSession(mainForkId, lease.leaseId, 'session-1');
  const handed = runs.pendingInput(mainForkId, lease.leaseId).at(-1)!.id;
  runs.answer(mainForkId, lease.leaseId, 'An answer.');
  runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });
  const ask = () => {
    runs.askForBrief(mainForkId);
    return runs.takeBriefAsk(mainForkId, lease.leaseId)!;
  };
  // The reply to the reader's ask, and to the ask once more that a too-long one brings.
  const reply = (...contents: string[]) => {
    const { seenUpTo } = ask();
    for (const content of contents) {
      runs.finalAnswer(mainForkId, lease.leaseId, content, seenUpTo, { briefOnly: true });
      runs.finishTurn(mainForkId, lease.leaseId, handed, { askedBrief: true });
    }
    expect(run().status).toBe('idle');
  };
  const run = () => store.snapshot(explorationId).forkRuns[0]!;
  return { ...context, explorationId, mainForkId, lease, handed, ask, reply, run };
}

describe('a reply to the Brief ask whose Brief is over the limit', () => {
  it('is logged with its length, not as having no Brief', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reply, mainForkId } = askedFork();
    reply(block(3_415), block(3_100));
    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      `Fork ${mainForkId}'s reply to the Brief ask had a Brief of 3415 characters, over the 3000 limit: not kept.`,
      `Fork ${mainForkId}'s reply to the Brief ask had a Brief of 3100 characters, over the 3000 limit: not kept.`,
    ]);
  });

  it("is kept on the fork's run for the page, until a Brief is kept", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reply, run, store, mainForkId } = askedFork();
    reply(block(3_415), block(3_100));
    expect(run().tooLongBrief).toEqual({ text: 'x'.repeat(3_100), length: 3_100 });
    expect(store.forkBrief(mainForkId)).toBeNull();
    reply('<brief>\nShort enough.\n</brief>');
    expect(run().tooLongBrief).toBeNull();
    expect(store.forkBrief(mainForkId)).toMatchObject({ text: 'Short enough.' });
  });

  it('is done with once a Brief is kept any other way: the answer tool, or the writer', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reply, run, store, runs, explorationId, mainForkId, lease } = askedFork();
    reply(block(3_415), block(3_100));
    store.submit(explorationId, mainForkId, 'Next');
    runs.pendingInput(mainForkId, lease.leaseId);
    runs.answer(mainForkId, lease.leaseId, 'Mid-turn.\n\n<brief>\nFrom the answer tool.\n</brief>');
    expect(run().tooLongBrief).toBeNull();

    const written = askedFork();
    written.reply(block(3_415), block(3_100));
    const cover = written.store.readFork(written.mainForkId).messages.at(-1)!.id;
    written.store.keepWrittenBrief(written.mainForkId, cover, 'From the writer.', null);
    expect(written.run().tooLongBrief).toBeNull();
  });

  it('is kept cut when very long, with its whole length for the page and the next ask', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ask, reply, run } = askedFork();
    reply(block(50_000), block(40_000));
    expect(run().tooLongBrief).toEqual({ text: 'x'.repeat(12_000), length: 40_000 });
    expect(ask().text).toMatch(/^Your Brief was 40,000 characters/);
  });

  it("is named, with its length, in the reader's next ask", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ask, reply } = askedFork();
    expect(ask().text).not.toContain('Your Brief was');
    reply(block(3_415), block(3_100));
    expect(ask().text).toMatch(
      /^Your Brief was 3,100 characters, over the 3,000 limit: write a shorter one\.\n\nReply with only this fork's Brief in a <brief> block, at most 3,000 characters/,
    );
  });
});
