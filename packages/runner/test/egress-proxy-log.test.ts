import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The first append to a log is slow, as on a busy disk: the ones after it start before it ends.
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  let appends = 0;
  return {
    ...original,
    appendFile: async (...args: Parameters<typeof original.appendFile>) => {
      appends += 1;
      if (appends === 1) await new Promise((resolve) => setTimeout(resolve, 200));
      return original.appendFile(...args);
    },
  };
});

const { startEgressProxy } = await import('../proxy/egress-proxy.mjs');

describe("the egress proxy's log", () => {
  const root = mkdtempSync(join(tmpdir(), 'egress-proxy-log-'));
  const policiesPath = join(root, 'policies');
  const logsPath = join(root, 'logs');
  let proxy: Server;
  let model: Server;
  let proxyPort: number;

  beforeAll(async () => {
    mkdirSync(policiesPath);
    mkdirSync(logsPath);
    mkdirSync(join(root, 'secrets'));
    writeFileSync(
      join(policiesPath, 'fork_o.json'),
      JSON.stringify({ token: 'fork_o-token', hosts: [] }),
    );
    ({ forward: proxy, model } = await startEgressProxy({
      port: 0,
      modelPort: 0,
      secretsPath: join(root, 'secrets'),
      policiesPath,
      logsPath,
      toolsHost: 'localhost:1',
    }));
    proxyPort = (proxy.address() as AddressInfo).port;
  });

  afterAll(() => {
    proxy.close();
    model.close();
    rmSync(root, { recursive: true, force: true });
  });

  const refused = (url: string) =>
    new Promise<void>((resolve, reject) => {
      const authorization = `Basic ${Buffer.from('fork_o:fork_o-token').toString('base64')}`;
      httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          path: url,
          headers: { 'proxy-authorization': authorization },
        },
        (response) => response.resume().on('end', resolve),
      )
        .on('error', reject)
        .end();
    });

  it('keeps the lines of one fork in the order they happened', async () => {
    for (const host of ['first.example.com', 'second.example.com', 'third.example.com']) {
      await refused(`http://${host}/`);
    }
    const logOf = () => {
      try {
        return readFileSync(join(logsPath, 'fork_o.log'), 'utf8');
      } catch {
        return '';
      }
    };
    await expect.poll(() => logOf().split('\n').filter(Boolean).length).toBe(3);
    expect(logOf().match(/(first|second|third)\.example\.com/g)).toEqual([
      'first.example.com',
      'second.example.com',
      'third.example.com',
    ]);
  });
});
