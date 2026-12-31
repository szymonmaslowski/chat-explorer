#!/usr/bin/env node
import '@chat-explorer/shared/suppress-warnings.js';
import { parseArgs } from 'node:util';
import { createDaemonClient, DaemonError } from '@chat-explorer/shared/http.js';
import { apiVersion, loadConfig } from '@chat-explorer/shared/config.js';
import { DaemonStartError, probe } from '@chat-explorer/shared/health.js';
import { ensureDaemon, stopDaemon } from './daemon/control.js';
import { servicePid, serviceRunsFor } from './daemon/service.js';
import { dictationAvailability } from '@chat-explorer/backend/dictation/availability.js';
import { whisperModelPath, whisperModels } from '@chat-explorer/backend/dictation/models.js';
import { openBrowser } from './open-browser.js';
import {
  InstallError,
  installDictation,
  megabytes,
  uninstallDictation,
} from '@chat-explorer/backend/dictation/install.js';
import { loadSettings, runnerSettingsEnv, SettingsError } from '@chat-explorer/backend/settings.js';
import { installSpeech, uninstallSpeech } from '@chat-explorer/backend/speech/install.js';
import { relativeTime } from '@chat-explorer/shared/time.js';
import type { ExplorationListItem } from '@chat-explorer/shared/types.js';
import { packageVersion } from '@chat-explorer/shared/version.js';

const usage = `Usage: chat-explorer <command>

Commands:
  start                       Start the daemon if it is not running and print its URL
  stop                        Stop the daemon
  status                      Show whether the daemon runs, its version and attached sessions
  runner                      Run the runner in the foreground, against CHAT_EXPLORER_BACKEND_URL
                              or the local daemon
  list [--archived|--deleted] [--json]
                              List explorations
  open [id] [--fork <forkId>] Open the UI in the browser
  archive <id>                Archive an exploration
  unarchive <id>              Bring an archived exploration back
  delete <id>                 Delete an exploration (restore brings it back)
  restore <id>                Bring a deleted exploration back, archived
  purge <id>                  Delete an exploration permanently
  service install             Run the daemon at login (macOS)
  service uninstall           Stop running the daemon at login
  dictation install [--model <name>]
                              Download the Whisper model for dictation
  dictation uninstall         Delete the Whisper models
  speech install              Install Chatterbox, the natural voice for reading aloud
  speech uninstall            Delete Chatterbox and the rendered speech
  factory-backfill [--apply]  Rebuild the phases of factory runs from before phases were recorded,
                              from their session files; a dry run unless --apply
  mcp                         Run the stdio MCP server (used by the Claude Code plugin)
  hook <name>                 Run a Claude Code hook handler (used by the plugin)
  --version                   Print the version`;

const config = loadConfig();
const request = createDaemonClient(config.baseUrl);
const ensureRunning = () => ensureDaemon(config, { version: packageVersion, apiVersion });

const truncate = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async runner() {
    Object.assign(process.env, runnerSettingsEnv(loadSettings(config)));
    await import('@chat-explorer/runner/main.js');
  },
  async 'factory-backfill'(args) {
    const { values } = parseArgs({ args, options: { apply: { type: 'boolean' } } });
    const { backfillFactoryRuns, BackfillRefusedError, describeBackfill } =
      await import('./factory-backfill.js');
    const { runnerEnginePaths } = await import('@chat-explorer/runner/engine-paths.js');
    const apply = values.apply ?? false;
    try {
      const report = backfillFactoryRuns({
        databasePath: config.databasePath,
        home: config.home,
        enginePaths: runnerEnginePaths(config),
        apply,
      });
      for (const line of describeBackfill(report, apply)) console.log(line);
    } catch (error) {
      if (!(error instanceof BackfillRefusedError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  },
  async start() {
    const { health, started } = await ensureRunning();
    console.log(
      `chat-explorer ${health.version} ${started ? 'started' : 'is running'} at ${config.baseUrl}`,
    );
  },

  async stop() {
    const stopped = await stopDaemon(config);
    console.log(stopped ? 'chat-explorer stopped.' : 'chat-explorer is not running.');
  },

  async status() {
    const current = await probe(config.baseUrl);
    if (current.state === 'stopped')
      return console.log(`chat-explorer is not running (port ${config.port}).`);
    if (current.state === 'foreign') {
      return console.log(`Port ${config.port} is used by another program.`);
    }
    const { version, pid } = current.health;
    console.log(`chat-explorer ${version} is running at ${config.baseUrl} (pid ${pid}).`);
    if (serviceRunsFor(config) && (await servicePid()) !== pid) {
      console.log(
        'This daemon was not started by the login service, so restarting the service does not replace it. Run: chat-explorer stop && chat-explorer start',
      );
    }
    const { model } = loadSettings(config).dictation;
    const dictation = dictationAvailability(whisperModelPath(config.modelsPath, model));
    console.log(`Dictation: ${dictation.available ? 'ready' : dictation.reason}`);
    const explorations = await request<ExplorationListItem[]>('/api/explorations');
    const attached = explorations.filter((exploration) => exploration.sessionStatus !== 'detached');
    if (attached.length === 0) return console.log('No Claude session is attached.');
    for (const exploration of attached) {
      console.log(
        `  ${exploration.id}  ${exploration.sessionStatus.padEnd(9)}  ${exploration.title}`,
      );
    }
  },

  async list(args) {
    const { values } = parseArgs({
      args,
      options: {
        json: { type: 'boolean' },
        archived: { type: 'boolean' },
        deleted: { type: 'boolean' },
      },
    });
    await ensureRunning();
    const query = values.deleted ? '?deleted=true' : values.archived ? '?archived=true' : '';
    const explorations = await request<ExplorationListItem[]>(`/api/explorations${query}`);
    if (values.json) return console.log(JSON.stringify(explorations, null, 2));
    if (explorations.length === 0) {
      return console.log(
        query ? 'No explorations here.' : 'No explorations yet. Run /explore-chat in Claude Code.',
      );
    }
    for (const exploration of explorations) {
      const forks = `${exploration.forkCount} fork${exploration.forkCount === 1 ? '' : 's'}`;
      console.log(
        `${exploration.id}  ${relativeTime(exploration.updatedAt).padEnd(11)}  ${forks.padEnd(8)}  ${truncate(exploration.title || '(untitled)', 60)}`,
      );
      if (exploration.summary)
        console.log(`${' '.repeat(12)}${truncate(exploration.summary, 100)}`);
    }
  },

  async open(args) {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { fork: { type: 'string' } },
    });
    await ensureRunning();
    const [explorationId] = positionals;
    const path = !explorationId
      ? '/'
      : values.fork
        ? `/e/${explorationId}/f/${values.fork}`
        : `/e/${explorationId}`;
    openBrowser(`${config.baseUrl}${path}`);
    console.log(`Opened ${config.baseUrl}${path}`);
  },

  async service([action]) {
    const { installService, uninstallService } = await import('./daemon/launchd.js');
    if (action === 'install') {
      const { launchAgentPath, health } = await installService(config);
      console.log(`chat-explorer ${health.version} runs at login (${launchAgentPath}).`);
      return;
    }
    if (action === 'uninstall') {
      const removed = await uninstallService();
      console.log(removed ? `Removed ${removed}.` : 'The chat-explorer service is not installed.');
      return;
    }
    throw new UsageError('chat-explorer service install|uninstall');
  },

  async dictation([action, ...args]) {
    if (action === 'install') {
      const { values } = parseArgs({ args, options: { model: { type: 'string' } } });
      const model = whisperModels.find((name) => name === values.model);
      if (values.model && !model) {
        throw new UsageError(`chat-explorer dictation install --model ${whisperModels.join('|')}`);
      }
      let printedMegabytes = -1;
      await installDictation({
        config,
        model: model ?? loadSettings(config).dictation.model,
        log: (line) => console.log(line),
        onProgress: (receivedBytes, totalBytes) => {
          const done = receivedBytes === totalBytes;
          const receivedMegabytes = megabytes(receivedBytes);
          if (receivedMegabytes === printedMegabytes && !done) return;
          printedMegabytes = receivedMegabytes;
          process.stdout.write(
            `\rDownloading ${receivedMegabytes} / ${megabytes(totalBytes)} MB${done ? '\n' : ''}`,
          );
        },
      });
      const current = await probe(config.baseUrl);
      if (current.state !== 'running') {
        return console.log('Dictation is ready. Start chat-explorer to use it.');
      }
      const settings = await request<{ dictation: boolean }>('/api/settings');
      console.log(
        settings.dictation
          ? 'Dictation is ready.'
          : 'The running daemon cannot find whisper-cli or the model. If it runs as a service, run chat-explorer service install again so it picks up your PATH.',
      );
      return;
    }
    if (action === 'uninstall') {
      const removed = await uninstallDictation(config);
      for (const path of removed) console.log(`Removed ${path}.`);
      if (removed.length === 0) console.log('No Whisper model is installed.');
      console.log('To remove whisper-cli too: brew uninstall whisper-cpp');
      return;
    }
    throw new UsageError('chat-explorer dictation install|uninstall');
  },

  async speech([action]) {
    if (action === 'install') {
      await installSpeech({ config, log: (line) => console.log(line) });
      console.log(
        'Chatterbox is ready. New answers are read with it, rendered as they arrive. Set "speech": { "engine": "say" } in config.json to go back to the Mac voices.',
      );
      return;
    }
    if (action === 'uninstall') {
      const removed = await uninstallSpeech(config);
      for (const path of removed) console.log(`Removed ${path}.`);
      if (removed.length === 0) console.log('Chatterbox is not installed.');
      return;
    }
    throw new UsageError('chat-explorer speech install|uninstall');
  },

  async mcp() {
    const { runShim } = await import('@chat-explorer/mcp/shim.js');
    await runShim({
      config,
      version: packageVersion,
      openUrl: process.env.CHAT_EXPLORER_NO_BROWSER ? () => {} : openBrowser,
      ensureDaemon: ensureRunning,
    });
  },

  async hook([name]) {
    const { runHook } = await import('@chat-explorer/mcp/hooks/run-hook.js');
    await runHook(name ?? '', config);
  },

  async archive([explorationId]) {
    await changeExploration('archive', explorationId, '/archive', 'POST', 'Archived');
  },

  async unarchive([explorationId]) {
    await changeExploration('unarchive', explorationId, '/unarchive', 'POST', 'Unarchived');
  },

  async delete([explorationId]) {
    await changeExploration('delete', explorationId, '', 'DELETE', 'Deleted');
  },

  async restore([explorationId]) {
    await changeExploration('restore', explorationId, '/restore', 'POST', 'Restored (archived)');
  },

  async purge([explorationId]) {
    await changeExploration('purge', explorationId, '?purge=true', 'DELETE', 'Permanently deleted');
  },
};

class UsageError extends Error {}

async function changeExploration(
  command: string,
  explorationId: string | undefined,
  pathSuffix: string,
  method: 'POST' | 'DELETE',
  done: string,
) {
  if (!explorationId) throw new UsageError(`chat-explorer ${command} <id>`);
  await ensureRunning();
  await request(`/api/explorations/${explorationId}${pathSuffix}`, { method });
  console.log(`${done} exploration ${explorationId}.`);
}

async function main([command, ...args]: string[]) {
  if (command === '--version' || command === '-v') return console.log(packageVersion);
  const run = command ? commands[command] : undefined;
  if (!run) {
    console.log(usage);
    process.exitCode = command && command !== '--help' && command !== 'help' ? 1 : 0;
    return;
  }
  await run(args);
}

main(process.argv.slice(2)).catch((error: Error) => {
  if (error instanceof UsageError) console.error(`Usage: ${error.message}`);
  else if (
    error instanceof DaemonStartError ||
    error instanceof DaemonError ||
    error instanceof SettingsError ||
    error instanceof InstallError
  )
    console.error(error.message);
  else console.error(error);
  process.exitCode = 1;
});
