import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  endedTurn,
  maxBlocks,
  readSinceLastStop,
  saveStopState,
  stopDecision,
} from '../src/hooks/stop.js';

const chatTool = (name: string) => `mcp__plugin_chat-explorer_chat-explorer__${name}`;
const prompt = (text: string) => JSON.stringify({ type: 'user', message: { content: text } });
const toolResult = () =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
  });
const text = (value: string, isSidechain = false) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain,
    message: { content: [{ type: 'text', text: value }] },
  });
const call = (name: string, input: Record<string, unknown> = {}, isSidechain = false) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain,
    message: { content: [{ type: 'tool_use', id: 't', name, input }] },
  });
const blockFeedback = () =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'text', text: 'Stop hook feedback:\nCall await_feedback now.' }] },
  });
const interrupt = () =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] },
  });

describe('what an ended turn posts', () => {
  it('posts the final text and the steps of a turn that worked with tools and posted nothing', () => {
    const lines = [
      text('An old turn.'),
      prompt('Start a 5 minute timer'),
      text('Starting it.'),
      call('Bash', { command: 'sleep 300' }),
      toolResult(),
      call(chatTool('read_fork'), { forkId: 'fork_a' }),
      toolResult(),
      text('The timer is done.'),
    ];

    expect(endedTurn(lines)).toEqual({
      update: 'The timer is done.\n\n**Steps**\n\n- Running sleep 300',
      interrupted: false,
    });
  });

  it.each([
    [
      'only waited for feedback',
      [call(chatTool('await_feedback')), toolResult(), text('Still waiting.')],
    ],
    [
      'posted a reply',
      [call('Bash', { command: 'ls' }), call(chatTool('add_message'), { inReplyTo: 'm' })],
    ],
    [
      'posted an update',
      [call('Bash', { command: 'ls' }), call(chatTool('add_message'), { kind: 'update' })],
    ],
    ['made no tool call', [text('Just words.')]],
    ['worked only in a subagent', [call('Bash', { command: 'ls' }, true), text('Done.')]],
  ])('posts nothing for a turn that %s', (_turn, turnLines) => {
    expect(endedTurn([prompt('Go'), ...turnLines]).update).toBeNull();
  });

  it('posts nothing for a turn the user stopped by hand, and says it was stopped', () => {
    const lines = [prompt('Go'), call('Bash', { command: 'pnpm test' }), interrupt()];

    expect(endedTurn(lines)).toEqual({ update: null, interrupted: true });
  });

  it('posts the steps alone when the turn ended with no text', () => {
    const lines = [prompt('Go'), text('Looking.'), call('Bash', { command: 'pnpm build' })];

    expect(endedTurn(lines).update).toBe('**Steps**\n\n- Running pnpm build');
  });

  it('cuts a long text and keeps to the first 20 steps', () => {
    const calls = Array.from({ length: 22 }, (_, index) =>
      call('Bash', { command: `step ${index}` }),
    );
    const lines = [prompt('Go'), ...calls, text('x'.repeat(5_000))];

    const update = endedTurn(lines).update!;

    expect(update.startsWith(`${'x'.repeat(3_999)}…\n\n**Steps**`)).toBe(true);
    expect(update.split('\n').slice(-2)).toEqual(['- Running step 19', '- and 2 more']);
  });

  it("takes a block's reason, handed back as a user entry, for part of the same turn", () => {
    const lines = [
      prompt('Go'),
      call('Bash', { command: 'pnpm build' }),
      blockFeedback(),
      text('Built.'),
    ];

    expect(endedTurn(lines).update).toBe('Built.\n\n**Steps**\n\n- Running pnpm build');
  });
});

describe('whether a turn end is sent back to wait for feedback', () => {
  const attached = {
    attached: true,
    listening: false,
    interrupted: false,
    stopHookActive: false,
    blocks: 0,
  };

  it(`sends it back ${maxBlocks} times in a row, then lets the session stop and says so`, () => {
    const first = stopDecision(attached);
    const second = stopDecision({ ...attached, stopHookActive: true, blocks: first.blocks });
    const third = stopDecision({ ...attached, stopHookActive: true, blocks: second.blocks });

    expect([first, second, third]).toEqual([
      { block: true, blocks: 1, stopped: false },
      { block: true, blocks: 2, stopped: false },
      { block: false, blocks: 2, stopped: true },
    ]);
  });

  it('counts again from none at a turn end that no block sent back, as after a new prompt', () => {
    expect(stopDecision({ ...attached, blocks: 2, stopHookActive: false })).toEqual({
      block: true,
      blocks: 1,
      stopped: false,
    });
  });

  it('never sends back a turn the user stopped by hand', () => {
    expect(stopDecision({ ...attached, interrupted: true })).toEqual({
      block: false,
      blocks: 0,
      stopped: true,
    });
  });

  it.each([
    ['is not attached', { attached: false }],
    ['has a wait for feedback open', { listening: true }],
  ])('leaves a session that %s alone', (_session, changes) => {
    expect(stopDecision({ ...attached, blocks: 1, stopHookActive: true, ...changes })).toEqual({
      block: false,
      blocks: 0,
      stopped: false,
    });
  });
});

describe("reading a session's transcript at each turn end", () => {
  function transcript(content: string) {
    const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-stop-'));
    const path = join(folder, 'session.jsonl');
    writeFileSync(path, content);
    return { folder, path };
  }

  it('reads the whole turn at the first turn end, then only what came after the last one', () => {
    const { folder, path } = transcript(`${prompt('Go')}\n${text('Done.')}\n`);
    const first = readSinceLastStop(path, folder, 's1');
    saveStopState(folder, 's1', first.position, 1);
    appendFileSync(path, `${call(chatTool('await_feedback'))}\n${text('Half')}`);

    const second = readSinceLastStop(path, folder, 's1');

    expect(first.lines).toEqual([prompt('Go'), text('Done.')]);
    expect(second).toMatchObject({ lines: [call(chatTool('await_feedback'))], blocks: 1 });
  });

  it('starts the first read of a long transcript at a whole line, and leaves a half-written one', () => {
    const filler = text('y'.repeat(1_000));
    const { folder, path } = transcript(
      `${`${filler}\n`.repeat(5_000)}${prompt('Go')}\n${text('Done.')}\n${text('Half')}`,
    );

    const { lines } = readSinceLastStop(path, folder, 's1');

    expect(lines.every((line) => JSON.parse(line))).toBe(true);
    expect(lines.slice(-2)).toEqual([prompt('Go'), text('Done.')]);
  });
});
