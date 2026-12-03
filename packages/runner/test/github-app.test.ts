import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Credential } from '../src/access-config.js';
import { appJwt, GitHubAppTokens, mintInstallationToken } from '../src/github-app.js';
import { checkedAccess } from '../src/run-spec.js';
import type { RunnerConfig } from '../src/runner-config.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const pemFile = join(mkdtempSync(join(tmpdir(), 'github-app-')), 'app.pem');
writeFileSync(pemFile, pem, { mode: 0o600 });

const app: Credential = {
  name: 'Forks App',
  type: 'github-app',
  file: pemFile,
  username: 'x-access-token',
  hosts: [],
  knownHosts: [],
  hidden: false,
  app: { appId: '123', installationId: '456' },
};

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

describe('a GitHub App', () => {
  it('signs in with a short JWT signed by its key', () => {
    const now = Date.UTC(2026, 11, 3, 12);
    const [header, payload, signature] = appJwt('123', pem, now).split('.');
    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(payload!)).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: '123' });
    const verified = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature!, 'base64url'));
    expect(verified).toBe(true);
  });

  it("asks GitHub for its installation's token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ token: 'ghs_token', expires_at: '2026-12-03T13:00:00Z' }),
        { status: 201 },
      );
    }) as typeof fetch;
    expect(await mintInstallationToken(app, fetchStub)).toEqual({
      token: 'ghs_token',
      expiresAt: Date.parse('2026-12-03T13:00:00Z'),
    });
    expect(calls[0]!.url).toBe('https://api.github.com/app/installations/456/access_tokens');
    expect(calls[0]!.init.method).toBe('POST');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toMatch(
      /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
    );
  });

  it("says why GitHub refused, without the App's key", async () => {
    const refused = (async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
      })) as unknown as typeof fetch;
    const failure = mintInstallationToken(app, refused);
    await expect(failure).rejects.toThrow(
      'GitHub refused a token for "Forks App": 401 Bad credentials',
    );
    await expect(failure).rejects.not.toThrow('PRIVATE KEY');
  });
});

describe("the runner's GitHub App tokens", () => {
  const hour = 60 * 60_000;

  it('hands out a token while it has 10 minutes left, then asks for a refresh', async () => {
    let now = 0;
    const tokens = new GitHubAppTokens([app], {
      mint: async () => ({ token: 'ghs_one', expiresAt: now + hour }),
      now: () => now,
    });
    expect(() => tokens.token('Forks App')).toThrow('has no token yet');
    await tokens.refresh();
    expect(tokens.token('Forks App')).toBe('ghs_one');
    now += 51 * 60_000;
    expect(() => tokens.token('Forks App')).toThrow('has no token');
  });

  it('keeps the last token when a refresh fails, and gives the reason once it runs out', async () => {
    let now = 0;
    let fail = false;
    const logged: string[] = [];
    const refreshed: number[] = [];
    const tokens = new GitHubAppTokens([app], {
      mint: async () => {
        if (fail) throw new Error('GitHub refused a token for "Forks App": 401 Bad credentials');
        return { token: 'ghs_one', expiresAt: now + hour };
      },
      log: (message) => logged.push(message),
      now: () => now,
    });
    tokens.onRefresh(() => refreshed.push(now));
    await tokens.refresh();
    fail = true;
    now += 30 * 60_000;
    await tokens.refresh();
    expect(tokens.token('Forks App')).toBe('ghs_one');
    expect(refreshed).toHaveLength(2);
    expect(logged).toEqual(['Runner: GitHub refused a token for "Forks App": 401 Bad credentials']);
    now += 25 * 60_000;
    expect(() => tokens.token('Forks App')).toThrow('401 Bad credentials');
  });

  it('does nothing without a GitHub App', async () => {
    const tokens = new GitHubAppTokens([{ ...app, type: 'token', app: undefined }], {
      mint: async () => {
        throw new Error('not called');
      },
    });
    await tokens.start();
    expect(() => tokens.token('Forks App')).toThrow('has no token yet');
  });
});

describe("a fork's credentials", () => {
  const signing: Credential = { ...app, name: 'Signing', type: 'signing', app: undefined };
  const config = (credentials: Credential[]) =>
    ({
      path: '/config.json',
      coding: { allowedHosts: null, credentials },
    }) as unknown as RunnerConfig;
  const network = (names: string[]) => ({ hosts: [], registries: [], credentials: names });

  it('may hold one GitHub App and one signing key', () => {
    const offered = [
      app,
      { ...app, name: 'Other App' },
      signing,
      { ...signing, name: 'Other key' },
    ];
    expect(
      checkedAccess(network(['Forks App', 'Signing']), config(offered)).credentials,
    ).toHaveLength(2);
    expect(() => checkedAccess(network(['Forks App', 'Other App']), config(offered))).toThrow(
      'one GitHub App at a time',
    );
    expect(() => checkedAccess(network(['Signing', 'Other key']), config(offered))).toThrow(
      'one commit signing key at a time',
    );
  });
});
