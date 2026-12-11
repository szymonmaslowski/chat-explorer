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

// GitHub answered, and refused: the App's ids or key are wrong, or it was uninstalled. Retrying
// won't help until the config is fixed.
export class GitHubRefusedError extends Error {}

// GitHub couldn't be reached, as when the network isn't back yet after the Mac wakes. The runner
// tries again by itself.
export class GitHubUnreachableError extends Error {}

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
  let response: Response;
  try {
    response = await fetchImplementation(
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
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GitHubUnreachableError(`GitHub couldn't be reached (${reason})`);
  }
  const body = (await response.json().catch(() => ({}))) as {
    token?: string;
    expires_at?: string;
    message?: string;
  };
  // A server error or a rate limit passes, so it is retried like a network failure.
  // GitHub's secondary rate limit answers 403 rather than 429, and says so in its message.
  const rateLimited =
    response.status === 429 || (response.status === 403 && /rate limit/i.test(body.message ?? ''));
  if (response.status >= 500 || rateLimited) {
    throw new GitHubUnreachableError(`GitHub answered ${response.status}`);
  }
  if (!response.ok || !body.token || !body.expires_at) {
    throw new GitHubRefusedError(
      `GitHub refused a token for "${credential.name}": ${response.status} ${body.message ?? ''}`.trim(),
    );
  }
  return { token: body.token, expiresAt: Date.parse(body.expires_at) };
}

// A token is replaced well before it runs out, so a git command never starts with one about to.
const refreshEveryMs = 30 * 60_000;
const usableForAtLeastMs = 10 * 60_000;
// After a failed refresh, tried again soon rather than at the next half hour, as when the Mac
// wakes before its network does.
export const retryDelaysMs = [15_000, 30_000, 60_000, 120_000, 300_000];

// Only an unreachable GitHub is waited out. Anything else, such as a refusal or a key file the
// runner can't read or use, needs the config fixed.
type Failure = { reason: string; unreachable: boolean };

// The current installation token of each GitHub App in the runner's config. The runner refreshes
// them on a timer and hands them to containers as files; the App's key stays with the runner.
export class GitHubAppTokens {
  private tokens = new Map<string, InstallationToken>();
  private failures = new Map<string, Failure>();
  private listeners: (() => void)[] = [];
  private minting = new Map<string, Promise<void>>();
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private credentials: Credential[],
    private options: {
      mint?: (credential: Credential) => Promise<InstallationToken>;
      log?: (message: string) => void;
      now?: () => number;
      setTimer?: (run: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
      clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
    } = {},
  ) {}

  private get apps() {
    return this.credentials.filter((credential) => credential.type === 'github-app');
  }

  // One request per App at a time: a refresh and a fork waiting for a token share it.
  private mintOne(credential: Credential) {
    const running = this.minting.get(credential.name);
    if (running) return running;
    const mint = this.options.mint ?? ((app) => mintInstallationToken(app));
    const attempt = mint(credential)
      .then((token) => {
        this.tokens.set(credential.name, token);
        const failed = this.failures.delete(credential.name);
        if (failed) this.options.log?.(`Runner: got a token for "${credential.name}" again.`);
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        // Logged once per reason, so a long time offline doesn't fill the log.
        const repeated = this.failures.get(credential.name)?.reason === reason;
        this.failures.set(credential.name, {
          reason,
          unreachable: error instanceof GitHubUnreachableError,
        });
        if (!repeated) this.options.log?.(`Runner: no token for "${credential.name}": ${reason}`);
      })
      .finally(() => this.minting.delete(credential.name));
    this.minting.set(credential.name, attempt);
    return attempt;
  }

  async refresh() {
    await this.mintAll(this.apps);
  }

  private async mintAll(credentials: Credential[]) {
    await Promise.all(credentials.map((credential) => this.mintOne(credential)));
    for (const listener of this.listeners) listener();
    this.scheduleRetry();
  }

  private get waitingOut() {
    return this.apps.filter((credential) => this.failures.get(credential.name)?.unreachable);
  }

  // Only the Apps GitHub couldn't be reached for are retried soon. A refusal waits for the
  // half-hourly refresh, since retrying can't fix the config.
  private scheduleRetry() {
    if (this.waitingOut.length === 0) {
      this.retries = 0;
      if (this.retryTimer) {
        (this.options.clearTimer ?? clearTimeout)(this.retryTimer);
        this.retryTimer = null;
      }
      return;
    }
    if (this.retryTimer) return;
    const delay = retryDelaysMs[Math.min(this.retries, retryDelaysMs.length - 1)]!;
    this.retries += 1;
    const setTimer = this.options.setTimer ?? ((run, delayMs) => setTimeout(run, delayMs).unref());
    this.retryTimer = setTimer(() => {
      this.retryTimer = null;
      void this.mintAll(this.waitingOut);
    }, delay);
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

  private usable(name: string) {
    const now = this.options.now?.() ?? Date.now();
    const current = this.tokens.get(name);
    return current && current.expiresAt - now > usableForAtLeastMs ? current.token : undefined;
  }

  // Gets a token now for each of these Apps that has none fit to use, before a fork's container
  // starts, so a fork doesn't fail while waiting for the next refresh.
  async ensure(names: string[]) {
    const missing = this.apps.filter(
      (credential) => names.includes(credential.name) && !this.usable(credential.name),
    );
    if (missing.length === 0) return;
    await this.mintAll(missing);
  }

  // The token to hand a container. Throws with the reason when there is none fit to use, so the
  // fork fails with it rather than with git asking for a password it can't type.
  token(name: string) {
    const token = this.usable(name);
    if (token) return token;
    const failure = this.failures.get(name);
    const start = `The GitHub App credential "${name}" has no token`;
    if (!failure) throw new Error(`${start} yet.`);
    if (failure.unreachable) {
      throw new Error(
        `${start}: ${failure.reason}. The runner tries again by itself; send your message again in a minute.`,
      );
    }
    throw new Error(
      `${start}: ${failure.reason}. Check its "appId", "installationId" and key, then restart the daemon.`,
    );
  }
}
