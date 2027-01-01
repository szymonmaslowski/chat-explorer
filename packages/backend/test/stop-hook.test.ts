import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@chat-explorer/shared/config.js';
import { runHook } from '@chat-explorer/mcp/hooks/run-hook.js';
import { createTestApp, freePort, seedConversation } from './helpers.js';

const bash = (command: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] },
  });
const text = (value: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: value }] } });
const prompt = (value: string) => JSON.stringify({ type: 'user', message: { content: value } });

let server: Server;
let context: ReturnType<typeof createTestApp> & ReturnType<typeof seedConversation>;
let transcriptPath: string;
const environment = { ...process.env };

beforeEach(async () => {
  const port = await freePort();
  const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-stop-hook-'));
  process.env.CHAT_EXPLORER_PORT = String(port);
  process.env.CHAT_EXPLORER_HOME = folder;
  transcriptPath = join(folder, 'session-a.jsonl');
  const app = createTestApp({ sessionLeases: true, port });
  context = { ...app, ...seedConversation(app.store) };
  context.store.attach({
    explorationId: context.explorationId,
    shimId: 'shim-a',
    sessionId: 'session-a',
    takeover: false,
  });
  server = createServer(getRequestListener(app.app.fetch));
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
});

afterEach(async () => {
  process.env = { ...environment };
  context.hub.stop();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// Runs the hook as the agent's engine does at a turn end, and returns what it printed.
// `branchOf` stands in for the git host, which looks a pull request's branch up.
async function turnEnd(
  lines: string[],
  stopHookActive = false,
  branchOf: (pullRequest: number) => string | null = () => null,
) {
  writeFileSync(transcriptPath, lines.map((line) => `${line}\n`).join(''));
  const input = {
    session_id: 'session-a',
    transcript_path: transcriptPath,
    stop_hook_active: stopHookActive,
  };
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', {
    value: Readable.from([Buffer.from(JSON.stringify(input))]),
    configurable: true,
  });
  const printed: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed.push(String(chunk));
    return true;
  });
  try {
    await runHook('stop', loadConfig(), { pullRequestBranch: () => branchOf });
  } finally {
    write.mockRestore();
    Object.defineProperty(process, 'stdin', stdin);
  }
  return printed.join('');
}

const timerTurn = [prompt('Start a timer'), bash('sleep 300'), text('The timer is done.')];

describe('the turn-end hook', () => {
  it("posts a turn's work to the main fork once, and sends the turn end back to wait for feedback", async () => {
    const { store, mainForkId } = context;

    const first = await turnEnd(timerTurn);
    const second = await turnEnd([...timerTurn, text('Still here.')], true);

    expect(JSON.parse(first)).toEqual({ decision: 'block', reason: 'Call await_feedback now.' });
    expect(JSON.parse(second)).toEqual({ decision: 'block', reason: 'Call await_feedback now.' });
    expect(store.readFork(mainForkId).messages.slice(2)).toMatchObject([
      { kind: 'update', text: 'The timer is done.\n\n**Steps**\n\n- Running sleep 300' },
    ]);
  });

  it('lets the session stop after two turn ends in a row were sent back, and shows it paused', async () => {
    const { hub, store, explorationId, mainForkId } = context;
    store.submit(explorationId, mainForkId, 'Start a timer');
    await hub.waitForFeedback({ explorationId, shimId: 'shim-a', waitMs: 10 });
    await turnEnd(timerTurn);
    await turnEnd(timerTurn, true);

    const third = await turnEnd(timerTurn, true);

    expect(third).toBe('');
    expect(hub.status(explorationId)).toBe('paused');
  });

  it("lets the session stop after two blocks, though the engine writes each block's reason into the transcript", async () => {
    const { hub, store, explorationId, mainForkId } = context;
    const feedback = JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'text', text: 'Stop hook feedback:\nCall await_feedback now.' }],
      },
    });
    await turnEnd(timerTurn);
    await turnEnd([...timerTurn, feedback, text('Calling it.')], true);

    const third = await turnEnd(
      [...timerTurn, feedback, text('Calling it.'), feedback, text('Calling it now.')],
      true,
    );

    expect(third).toBe('');
    expect(hub.status(explorationId)).toBe('paused');
    expect(store.readFork(mainForkId).messages).toHaveLength(3);
  });

  it('posts the turn’s work to the forks it pushed and merged to, as well as the main fork', async () => {
    const { store, answer, mainForkId } = context;
    const pushed = store.forkAtAnswer(answer.id);
    const merged = store.forkAtAnswer(answer.id);
    const updates = (forkId: string) =>
      store
        .readFork(forkId)
        .messages.filter((message) => message.forkId === forkId && message.kind === 'update')
        .map((message) => message.text);

    await turnEnd(
      [
        prompt('Ship both'),
        bash(`git push origin fork/${pushed.id}/topic`),
        bash('gh pr merge 7 --auto'),
        text('Shipped.'),
      ],
      false,
      (pullRequest) => (pullRequest === 7 ? `fork/${merged.id}/other` : null),
    );

    const steps = `Shipped.\n\n**Steps**\n\n- Running git push origin fork/${pushed.id}/topic\n- Running gh pr merge 7 --auto`;
    expect([updates(mainForkId), updates(pushed.id), updates(merged.id)]).toEqual([
      [steps],
      [`Work this session did about this fork:\n\n${steps}`],
      [`Work this session did about this fork:\n\n${steps}`],
    ]);
  });

  it('prints and posts nothing for a session attached to no chat', async () => {
    const { store, mainForkId } = context;
    store.detach('shim-a');

    const printed = await turnEnd(timerTurn);

    expect(printed).toBe('');
    expect(store.readFork(mainForkId).messages).toHaveLength(2);
  });
});
