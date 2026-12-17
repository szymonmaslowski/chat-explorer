import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { superviseRunner } from '../src/daemon/runner-supervisor.js';

const runnerEntry = fileURLToPath(new URL('./fixtures/stubborn-runner.mjs', import.meta.url));
const folders: string[] = [];

const until = async (condition: () => boolean, timeoutMs = 3_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

function startStubborn() {
  const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-supervisor-'));
  folders.push(folder);
  const logPath = join(folder, 'runner.log');
  const started: string[] = [];
  const supervisor = superviseRunner({
    logPath,
    env: {},
    onStart: (runnerId) => started.push(runnerId),
    runnerEntry,
    killAfterMs: 200,
  });
  const log = () => readFileSync(logPath, 'utf8');
  return { supervisor, started, log };
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('the runner supervisor', () => {
  it('gives the runner the id it reports to the backend', async () => {
    const { supervisor, started, log } = startStubborn();
    await until(() => log().trim().length > 0);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatch(/^runner-[0-9a-f]{12}$/);
    expect(log().trim().split('\n')).toContain(started[0]);
    await supervisor.stop();
  });

  it('kills a runner that ignores the request to stop', async () => {
    const { supervisor, log } = startStubborn();
    await until(() => log().trim().length > 0);
    const pid = supervisor.pid()!;
    await supervisor.stop();
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
