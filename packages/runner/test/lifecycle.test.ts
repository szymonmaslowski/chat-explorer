import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { shutdownOnce } from '../src/lifecycle.js';

const until = async (condition: () => boolean, timeoutMs = 5_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// A process that ended but that nobody reaped yet still has a pid: it shows as a zombie.
const isAlive = (pid: number) => {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
      .trim()
      .startsWith('Z');
  } catch {
    return false;
  }
};

function recorder(stop: () => Promise<void>) {
  const calls: string[] = [];
  const exits: number[] = [];
  const shutdown = shutdownOnce({
    stop: () => {
      calls.push('stop');
      return stop();
    },
    forceStop: () => calls.push('forceStop'),
    exit: (code) => exits.push(code),
    deadlineMs: 50,
    log: () => {},
  });
  return { shutdown, calls, exits };
}

describe('the runner shutting down', () => {
  it('exits cleanly once the stop finishes', async () => {
    const { shutdown, calls, exits } = recorder(async () => {});
    shutdown('asked to stop.');
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
    expect(calls).toEqual(['stop']);
  });

  it('forces a stop that never finishes, and exits anyway', async () => {
    const { shutdown, calls, exits } = recorder(() => new Promise(() => {}));
    shutdown('asked to stop.');
    await until(() => exits.length > 0);
    expect(exits).toEqual([1]);
    expect(calls).toEqual(['stop', 'forceStop']);
  });

  it('stops once however often it is asked', async () => {
    const { shutdown, calls, exits } = recorder(() => new Promise(() => {}));
    shutdown('asked to stop.');
    shutdown('asked to stop.');
    shutdown('its daemon is gone.');
    await until(() => exits.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toEqual(['stop', 'forceStop']);
    expect(exits).toEqual([1]);
  });

  it('is not kept alive by the watch on its daemon', async () => {
    const child = fileURLToPath(new URL('./fixtures/daemon-child-idle.mjs', import.meta.url));
    const runner = spawn(process.execPath, [child], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    try {
      const code = await new Promise<number | null>((resolve) => runner.once('exit', resolve));
      expect(code).toBe(0);
    } finally {
      runner.kill('SIGKILL');
    }
  });

  it('exits when its daemon is killed outright', async () => {
    const parent = fileURLToPath(new URL('./fixtures/daemon-parent.mjs', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [parent]).catch(
      (error: { stdout: string }) => error,
    );
    const childPid = Number(stdout.trim());
    expect(childPid).toBeGreaterThan(0);
    try {
      await until(() => !isAlive(childPid));
    } finally {
      if (isAlive(childPid)) process.kill(childPid, 'SIGKILL');
    }
  });
});
