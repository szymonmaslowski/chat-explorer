import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtime } from '../src/container-runtime.js';
import { daemonGatewayHost, daemonHost, ensureEgress, toolsHost } from '../src/egress.js';
import { toolsUrl } from '../src/start.js';

const egressFolders: string[] = [];
const makeEgressFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), 'chat-explorer-egress-'));
  egressFolders.push(folder);
  return folder;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of egressFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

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
    const egressPath = makeEgressFolder();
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
    const egressPath = makeEgressFolder();
    await ensureEgress({ image: 'image', port: 4517, toolsPort: 4518, egressPath });
    const run = calls.find((args) => args[0] === 'run')!;
    expect(run.slice(run.indexOf('image'))).toEqual([
      'image',
      'node',
      '/egress/proxy/start-egress-proxy.mjs',
    ]);
    const mount = run.find((argument) => argument.endsWith(':/egress/proxy:ro'))!;
    expect(mount.startsWith(join(egressPath, 'proxy'))).toBe(true);
    expect(readdirSync(join(egressPath, 'proxy')).sort()).toEqual([
      'egress-proxy.mjs',
      'start-egress-proxy.mjs',
    ]);
  });
});
