import { loadConfig } from '@chat-explorer/shared/config.js';
import { readMachineToken } from '@chat-explorer/shared/machine-token.js';
import { onDaemonGone, shutdownOnce } from './lifecycle.js';
import type { Runner } from './runner.js';
import { startRunner } from './start.js';

// Shorter than the daemon's wait for the runner, which is shorter than the service manager's wait
// for the daemon, so each one can still end cleanly.
const stopDeadlineMs = 10_000;

// The runner as its own process. It reaches the backend only over HTTP with the machine token, so
// the backend can be the daemon next to it or, later, one in the cloud.
const config = loadConfig();
const backendUrl = process.env.CHAT_EXPLORER_BACKEND_URL ?? config.baseUrl;
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

// Set up before the runner starts, which can take minutes while an image builds.
let runner: Runner | null = null;
const shutdown = shutdownOnce({
  stop: async () => await runner?.stop(),
  forceStop: () => runner?.forceStop(),
  exit: (code) => process.exit(code),
  deadlineMs: stopDeadlineMs,
  log,
});
onDaemonGone(process, () => shutdown('its daemon is gone.'));
process.on('SIGTERM', () => shutdown('asked to stop.'));
process.on('SIGINT', () => shutdown('asked to stop.'));

runner = await startRunner({
  baseUrl: backendUrl,
  port: config.port,
  toolsPort: config.toolsPort,
  machineToken: readMachineToken(config.machineTokenPath),
  runnerPath: config.runnerPath,
  filesPath: config.filesPath,
  workspacesPath: config.workspacesPath,
  maxParallel: runnerSetting('CHAT_EXPLORER_RUNNER_MAX_PARALLEL'),
  idleMinutes: runnerSetting('CHAT_EXPLORER_RUNNER_IDLE_MINUTES'),
  runnerId: requiredEnvironment('CHAT_EXPLORER_RUNNER_ID'),
  onReplaced: (reason) => shutdown(reason),
  log,
});

// The daemon reads the settings file and passes the runner its part when it starts it.
function runnerSetting(name: string) {
  const value = Number(process.env[name]);
  if (!(value > 0)) throw new Error(`${name} is not set: start the runner through the daemon.`);
  return value;
}

function requiredEnvironment(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: start the runner through the daemon.`);
  return value;
}
