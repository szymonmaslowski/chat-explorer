import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Credential } from './access-config.js';

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

// The App signs in with a JWT it signs with its private key. GitHub allows at most 10 minutes, and
// the start is set a minute back in case this machine's clock runs ahead of GitHub's.
export function appJwt(appId: string, privateKey: string, nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

export interface InstallationToken {
  token: string;
  expiresAt: number;
}

// An installation token: what the App may do in the repositories it is installed on, for an hour.
export async function mintInstallationToken(
  credential: Credential,
  fetchImplementation: typeof fetch = fetch,
): Promise<InstallationToken> {
  if (!credential.app) throw new Error(`"${credential.name}" is not a GitHub App.`);
  const jwt = appJwt(credential.app.appId, readFileSync(credential.file, 'utf8'));
  const response = await fetchImplementation(
    `https://api.github.com/app/installations/${credential.app.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30_000),
    },
  );
  const body = (await response.json().catch(() => ({}))) as {
    token?: string;
    expires_at?: string;
    message?: string;
  };
  if (!response.ok || !body.token || !body.expires_at) {
    throw new Error(
      `GitHub refused a token for "${credential.name}": ${response.status} ${body.message ?? ''}`.trim(),
    );
  }
  return { token: body.token, expiresAt: Date.parse(body.expires_at) };
}

// A token is replaced well before it runs out, so a git command never starts with one about to.
const refreshEveryMs = 30 * 60_000;
const usableForAtLeastMs = 10 * 60_000;

// The current installation token of each GitHub App in the runner's config. The runner refreshes
// them on a timer and hands them to containers as files; the App's key stays with the runner.
export class GitHubAppTokens {
  private tokens = new Map<string, InstallationToken>();
  private failures = new Map<string, string>();
  private listeners: (() => void)[] = [];

  constructor(
    private credentials: Credential[],
    private options: {
      mint?: (credential: Credential) => Promise<InstallationToken>;
      log?: (message: string) => void;
      now?: () => number;
    } = {},
  ) {}

  private get apps() {
    return this.credentials.filter((credential) => credential.type === 'github-app');
  }

  async refresh() {
    const mint = this.options.mint ?? ((credential) => mintInstallationToken(credential));
    await Promise.all(
      this.apps.map(async (credential) => {
        try {
          this.tokens.set(credential.name, await mint(credential));
          this.failures.delete(credential.name);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.failures.set(credential.name, reason);
          this.options.log?.(`Runner: ${reason}`);
        }
      }),
    );
    for (const listener of this.listeners) listener();
  }

  // Refreshes now, then on a timer. Resolves once the first tokens are in, or have failed.
  start() {
    if (this.apps.length === 0) return Promise.resolve();
    setInterval(() => void this.refresh(), refreshEveryMs).unref();
    return this.refresh();
  }

  onRefresh(listener: () => void) {
    this.listeners.push(listener);
  }

  // The token to hand a container. Throws with the reason when there is none fit to use, so the
  // fork fails with it rather than with git asking for a password it can't type.
  token(name: string) {
    const now = this.options.now?.() ?? Date.now();
    const current = this.tokens.get(name);
    if (current && current.expiresAt - now > usableForAtLeastMs) return current.token;
    const failure = this.failures.get(name);
    throw new Error(
      `The GitHub App credential "${name}" has no token${failure ? `: ${failure}` : ' yet'}. Check its "appId", "installationId" and key, then restart the daemon.`,
    );
  }
}
