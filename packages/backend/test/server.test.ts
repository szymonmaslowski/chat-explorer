import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@chat-explorer/shared/config.js';
import { startBackend } from '../src/server.js';
import { loadSettings } from '../src/settings.js';
import { freePort } from './helpers.js';

let config: ReturnType<typeof loadConfig>;
const heldPorts: (Server | NetServer)[] = [];

const listen = (server: Server | NetServer, port: number) =>
  new Promise<void>((resolve) => {
    heldPorts.push(server);
    server.listen(port, '127.0.0.1', resolve);
  });

const holdWithDaemon = (port: number) =>
  listen(
    createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({ name: 'chat-explorer', version: '1.0.0', apiVersion: 1, pid: 1 }),
      );
    }),
    port,
  );

const holdWithOtherProgram = (port: number) => listen(createNetServer(), port);

// The real process ends at the first exit; here the test records it and stops the backend itself.
async function startAndAwaitExit() {
  const exited = new Promise<number | string | null | undefined>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      resolve(code);
      return undefined as never;
    });
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const backend = startBackend({
    config,
    settings: loadSettings(config),
    onListening: () => {},
    beforeShutdown: async () => {},
  });
  const exitCode = await exited;
  // Closes the main listener when it bound; the database the exit already closed then throws.
  await backend.shutdown().catch(() => {});
  return { exitCode, logged: log.mock.calls.flat(), errors: error.mock.calls.flat() };
}

beforeEach(async () => {
  process.env.CHAT_EXPLORER_HOME = mkdtempSync(join(tmpdir(), 'chat-explorer-test-'));
  process.env.CHAT_EXPLORER_PORT = String(await freePort());
  process.env.CHAT_EXPLORER_TOOLS_PORT = String(await freePort());
  config = loadConfig();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    heldPorts.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
  rmSync(config.home, { recursive: true, force: true });
});

describe('starting the backend on taken ports', () => {
  it('exits with 0 when a running daemon holds both ports', async () => {
    await holdWithDaemon(config.port);
    await holdWithOtherProgram(config.toolsPort);

    const result = await startAndAwaitExit();

    expect(result).toMatchObject({
      exitCode: 0,
      logged: [`chat-explorer is already running on port ${config.port}.`],
    });
  });

  it('exits with 4 when another program holds the tools port', async () => {
    await holdWithOtherProgram(config.toolsPort);

    const result = await startAndAwaitExit();

    expect(result).toMatchObject({
      exitCode: 4,
      errors: [expect.stringContaining('CHAT_EXPLORER_TOOLS_PORT')],
    });
  });
});
