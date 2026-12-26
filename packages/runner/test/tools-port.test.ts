import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtime } from '../src/container-runtime.js';
import { daemonGatewayHost, daemonHost, ensureEgress, toolsHost } from '../src/egress.js';
import { toolsUrl } from '../src/start.js';

afterEach(() => vi.restoreAllMocks());

describe("containers and the daemon's ports", () => {
  it('call the job tools on the tools port, never the main port', () => {
    expect(toolsUrl(4518)).toBe('http://host.docker.internal:4518/api/tools/mcp');
    expect(toolsHost(4518)).toBe('host.docker.internal:4518');
  });

  it('start the proxy with the tools host allowed and the main port blocked', async () => {
    const calls: string[][] = [];
    vi.spyOn(runtime, 'command').mockImplementation(async (args) => {
      calls.push(args);
      return { code: 0, output: '' };
    });
    const egressPath = mkdtempSync(join(tmpdir(), 'chat-explorer-egress-'));
    await ensureEgress({ image: 'image', port: 4517, toolsPort: 4518, egressPath });
    const run = calls.find((args) => args[0] === 'run')!;
    const environment = run[run.indexOf('--env') + 1]!;
    const options = JSON.parse(environment.replace(/^EGRESS_OPTIONS=/, ''));
    expect(options.toolsHost).toBe('host.docker.internal:4518');
    expect(options.blockedHosts).toEqual([daemonHost(4517), daemonGatewayHost(4517)]);
    expect(daemonGatewayHost(4517)).toBe('gateway.docker.internal:4517');
    expect(daemonHost(4517)).toBe('host.docker.internal:4517');
  });

  it('start the proxy from a mounted file, not a script on the command line', async () => {
    const calls: string[][] = [];
    vi.spyOn(runtime, 'command').mockImplementation(async (args) => {
      calls.push(args);
      return { code: 0, output: '' };
    });
    const egressPath = mkdtempSync(join(tmpdir(), 'chat-explorer-egress-'));
    await ensureEgress({ image: 'image', port: 4517, toolsPort: 4518, egressPath });
    const run = calls.find((args) => args[0] === 'run')!;
    expect(run.slice(run.indexOf('image'))).toEqual([
      'image',
      'node',
      '/egress/proxy/start-egress-proxy.mjs',
    ]);
    expect(run.some((argument) => argument.endsWith(':/egress/proxy:ro'))).toBe(true);
  });

  it('read the proxy options from the environment when the start file runs', async () => {
    const freePort = () =>
      new Promise<number>((resolve) => {
        const probe = net.createServer().listen(0, () => {
          const { port } = probe.address() as net.AddressInfo;
          probe.close(() => resolve(port));
        });
      });
    const port = await freePort();
    const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-proxy-'));
    const options = {
      port,
      modelPort: await freePort(),
      policiesPath: folder,
      secretsPath: folder,
      logsPath: folder,
      toolsHost: 'host.docker.internal:4518',
    };
    const startFile = fileURLToPath(new URL('../proxy/start-egress-proxy.mjs', import.meta.url));
    const child = spawn('node', [startFile], {
      env: { ...process.env, EGRESS_OPTIONS: JSON.stringify(options) },
    });
    try {
      const listening = await vi.waitFor(
        () =>
          new Promise<boolean>((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1', () => {
              socket.destroy();
              resolve(true);
            });
            socket.on('error', reject);
          }),
        { timeout: 10_000, interval: 100 },
      );
      expect(listening).toBe(true);
    } finally {
      child.kill();
    }
  });
});
