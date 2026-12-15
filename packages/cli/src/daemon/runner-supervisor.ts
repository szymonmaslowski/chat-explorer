import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const defaultRunnerEntry = fileURLToPath(import.meta.resolve('@chat-explorer/runner/main.js'));
const restartDelaysMs = [1_000, 5_000, 30_000];
// A runner that stayed up this long counts as healthy again, so its next crash restarts quickly.
const healthyAfterMs = 60_000;
// The runner forces its own stop after 10 s. This catches one that can't, and still ends before
// the service manager kills the daemon, 20 s after asking it to stop.
const defaultKillAfterMs = 15_000;

// Keeps the runner process going next to the daemon: starts it, restarts it after a crash with a
// growing pause, and stops it with the daemon. Each start gets a new id, and `onStart` tells the
// backend, which then refuses calls from any other runner.
export function superviseRunner(options: {
  logPath: string;
  env: NodeJS.ProcessEnv;
  onStart: (runnerId: string) => void;
  runnerEntry?: string;
  killAfterMs?: number;
}) {
  const runnerEntry = options.runnerEntry ?? defaultRunnerEntry;
  const killAfterMs = options.killAfterMs ?? defaultKillAfterMs;
  let child: ChildProcess | null = null;
  let stopped = false;
  let crashes = 0;

  const start = () => {
    const log = openSync(options.logPath, 'a');
    const startedAt = Date.now();
    const runnerId = `runner-${randomBytes(6).toString('hex')}`;
    options.onStart(runnerId);
    // The channel closes when this process ends, even when it is killed, and the runner stops then.
    child = spawn(process.execPath, [runnerEntry], {
      stdio: ['ignore', log, log, 'ipc'],
      env: { ...process.env, ...options.env, CHAT_EXPLORER_RUNNER_ID: runnerId },
    });
    closeSync(log);
    child.on('exit', () => {
      child = null;
      if (stopped) return;
      crashes = Date.now() - startedAt > healthyAfterMs ? 0 : crashes + 1;
      const delay = restartDelaysMs[Math.min(crashes, restartDelaysMs.length - 1)]!;
      setTimeout(() => !stopped && start(), delay).unref();
    });
  };

  start();
  return {
    pid: () => child?.pid ?? null,
    stop: () =>
      new Promise<void>((resolve) => {
        stopped = true;
        const running = child;
        if (!running) return resolve();
        const kill = setTimeout(() => running.kill('SIGKILL'), killAfterMs);
        running.once('exit', () => {
          clearTimeout(kill);
          resolve();
        });
        running.kill('SIGTERM');
      }),
  };
}
