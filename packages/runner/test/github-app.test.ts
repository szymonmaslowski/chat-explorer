import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Credential } from '../src/access-config.js';
import {
  appJwt,
  GitHubAppTokens,
  GitHubRefusedError,
  GitHubUnreachableError,
  mintInstallationToken,
  retryDelaysMs,
} from '../src/github-app.js';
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
        if (fail) {
          throw new GitHubRefusedError(
            'GitHub refused a token for "Forks App": 401 Bad credentials',
          );
        }
        return { token: 'ghs_one', expiresAt: now + hour };
      },
      log: (message) => logged.push(message),
      now: () => now,
      setTimer: () => setTimeout(() => {}, 0),
    });
    tokens.onRefresh(() => refreshed.push(now));
    await tokens.refresh();
    fail = true;
    now += 30 * 60_000;
    await tokens.refresh();
    expect(tokens.token('Forks App')).toBe('ghs_one');
    expect(refreshed).toHaveLength(2);
    expect(logged).toEqual([
      'Runner: no token for "Forks App": GitHub refused a token for "Forks App": 401 Bad credentials',
    ]);
    now += 25 * 60_000;
    expect(() => tokens.token('Forks App')).toThrow('401 Bad credentials');
  });

  it('tries again soon after a failed refresh, backing off, and logs the recovery', async () => {
    let failing = true;
    let calls = 0;
    const logged: string[] = [];
    const timers: { run: () => void; delayMs: number }[] = [];
    const tokens = new GitHubAppTokens([app], {
      mint: async () => {
        calls += 1;
        if (failing) throw new GitHubUnreachableError("GitHub couldn't be reached (fetch failed)");
        return { token: 'ghs_back', expiresAt: Date.now() + hour };
      },
      log: (message) => logged.push(message),
      setTimer: (run, delayMs) => {
        timers.push({ run, delayMs });
        return setTimeout(() => {}, 0);
      },
    });
    const fire = async () => {
      timers.at(-1)!.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await tokens.refresh();
    expect(timers.map((timer) => timer.delayMs)).toEqual([retryDelaysMs[0]]);
    await fire();
    await fire();
    expect(timers.map((timer) => timer.delayMs)).toEqual(retryDelaysMs.slice(0, 3));
    failing = false;
    await fire();
    expect(calls).toBe(4);
    expect(tokens.token('Forks App')).toBe('ghs_back');
    expect(logged.at(-1)).toBe('Runner: got a token for "Forks App" again.');
    expect(timers).toHaveLength(3);
    failing = true;
    await tokens.refresh();
    expect(timers.at(-1)!.delayMs).toBe(retryDelaysMs[0]);
  });

  it('gets a token on demand for a fork when the last one ran out, in one request', async () => {
    let now = 0;
    let calls = 0;
    const tokens = new GitHubAppTokens([app], {
      mint: async () => {
        calls += 1;
        return { token: `ghs_${calls}`, expiresAt: now + hour };
      },
      now: () => now,
      setTimer: () => setTimeout(() => {}, 0),
    });
    await tokens.refresh();
    now += 70 * 60_000;
    expect(() => tokens.token('Forks App')).toThrow('has no token');
    await Promise.all([tokens.ensure(['Forks App']), tokens.ensure(['Forks App', 'Other'])]);
    expect(calls).toBe(2);
    expect(tokens.token('Forks App')).toBe('ghs_2');
    await tokens.ensure(['Forks App']);
    expect(calls).toBe(2);
  });

  it('says to wait when GitHub is unreachable, and to check the config when GitHub refuses', async () => {
    const unreachable = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const busy = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    const refused = (async () =>
      new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
      })) as unknown as typeof fetch;
    const failWith = async (fetchStub: typeof fetch) => {
      const tokens = new GitHubAppTokens([app], {
        mint: (credential) => mintInstallationToken(credential, fetchStub),
        setTimer: () => setTimeout(() => {}, 0),
      });
      await tokens.ensure(['Forks App']);
      try {
        tokens.token('Forks App');
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('expected no token');
    };
    for (const message of [await failWith(unreachable), await failWith(busy)]) {
      expect(message).toMatch(/^The GitHub App credential "Forks App" has no token: GitHub/);
      expect(message).toContain('The runner tries again by itself');
      expect(message).not.toContain('appId');
    }
    expect(await failWith(unreachable)).toContain("GitHub couldn't be reached (fetch failed)");
    const refusal = await failWith(refused);
    expect(refusal).toContain('GitHub refused a token for "Forks App": 404 Not Found');
    expect(refusal).toContain('Check its "appId", "installationId" and key');
  });

  it('retries soon only the Apps GitHub could not be reached for, and drops the retry on success', async () => {
    const calls = new Map<string, number>();
    let unreachable = true;
    const timers: { run: () => void; delayMs: number }[] = [];
    const cleared: number[] = [];
    const other: Credential = { ...app, name: 'Other App' };
    const tokens = new GitHubAppTokens([app, other], {
      mint: async (credential) => {
        calls.set(credential.name, (calls.get(credential.name) ?? 0) + 1);
        if (credential.name === 'Forks App' && unreachable) {
          throw new GitHubUnreachableError("GitHub couldn't be reached (fetch failed)");
        }
        return { token: 'ghs_ok', expiresAt: Date.now() + hour };
      },
      setTimer: (run, delayMs) => {
        timers.push({ run, delayMs });
        return setTimeout(() => {}, 0);
      },
      clearTimer: () => cleared.push(timers.length),
    });
    await tokens.refresh();
    timers.at(-1)!.run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Object.fromEntries(calls)).toEqual({ 'Forks App': 2, 'Other App': 1 });
    unreachable = false;
    await tokens.refresh();
    expect(cleared).toEqual([2]);
  });

  it("doesn't retry a refusal soon: retrying can't fix the config", async () => {
    const timers: number[] = [];
    const tokens = new GitHubAppTokens([app], {
      mint: async () => {
        throw new GitHubRefusedError('GitHub refused a token for "Forks App": 404 Not Found');
      },
      setTimer: (_run, delayMs) => {
        timers.push(delayMs);
        return setTimeout(() => {}, 0);
      },
    });
    await tokens.refresh();
    expect(timers).toEqual([]);
  });

  it("points at the config when the App's key file can't be read", async () => {
    const tokens = new GitHubAppTokens([{ ...app, file: join(tmpdir(), 'no-such-app.pem') }], {
      setTimer: () => setTimeout(() => {}, 0),
    });
    await tokens.ensure(['Forks App']);
    expect(() => tokens.token('Forks App')).toThrow(
      /ENOENT.*Check its "appId", "installationId" and key/,
    );
  });

  it('waits out a rate limit like an unreachable GitHub, including the secondary limit', async () => {
    const answer = (status: number, message: string) =>
      (async () =>
        new Response(JSON.stringify({ message }), { status })) as unknown as typeof fetch;
    for (const fetchStub of [
      answer(429, 'Too many requests'),
      answer(403, 'You have exceeded a secondary rate limit.'),
    ]) {
      await expect(mintInstallationToken(app, fetchStub)).rejects.toBeInstanceOf(
        GitHubUnreachableError,
      );
    }
    await expect(
      mintInstallationToken(app, answer(403, 'Resource not accessible by integration')),
    ).rejects.toBeInstanceOf(GitHubRefusedError);
  });

  it('logs a failure once per reason, however often it repeats', async () => {
    const logged: string[] = [];
    let reason = "GitHub couldn't be reached (fetch failed)";
    const tokens = new GitHubAppTokens([app], {
      mint: async () => {
        throw new GitHubUnreachableError(reason);
      },
      log: (message) => logged.push(message),
      setTimer: () => setTimeout(() => {}, 0),
    });
    await tokens.refresh();
    await tokens.refresh();
    await tokens.refresh();
    reason = 'GitHub answered 503';
    await tokens.refresh();
    expect(logged).toEqual([
      'Runner: no token for "Forks App": GitHub couldn\'t be reached (fetch failed)',
      'Runner: no token for "Forks App": GitHub answered 503',
    ]);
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
