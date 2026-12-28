import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { GateRequest, GateVerdict } from '@chat-explorer/shared/factory.js';
import { appJwt } from '../github-app.js';
import type { ReviewAppConfig } from '../runner-config.js';

// The check the ruleset of `main` requires, which only the review App may post.
export const reviewCheckName = 'agent-review';

// What the gate asks of the git host. Its credential stays on this machine: no container gets it.
export interface GitHost {
  // The pull request with this number in `repository` (owner/name), or null when there is none.
  pullRequest(
    repository: string,
    number: number,
  ): Promise<{ headSha: string; repository: string } | null>;
  postPassingCheck(repository: string, sha: string, summary: string): Promise<void>;
}

export interface ReviewGate {
  check(request: GateRequest): Promise<GateVerdict>;
}

const refuse = (reason: string): GateVerdict => ({ posted: false, reason });

// owner/name of a remote URL on the git host, in any of the forms git takes, or null.
export function hostedRepository(url: string) {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@(?:ssh\.)?github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

// A repository's remote URLs, read from its config without its includes and with nothing it names
// run: the fork could have written that config.
export function remoteUrls(repository: string) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.fsmonitor=false',
      '-C',
      repository,
      'config',
      '--local',
      '--no-includes',
      '--get-regexp',
      '^remote\\..*\\.url$',
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
  );
  return (result.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(' ') + 1));
}

// The gate: a pull request may carry the review's pass only for the exact head a factory run
// reached Done with, from a repository that was clean then and whose remote is the pull request's
// own repository. Everything it checks comes from the runner's records and the git host, never
// from the fork's word.
export function reviewGate(options: {
  host: GitHost;
  workspaceOf: (request: GateRequest) => string;
  remotesOf?: (repository: string) => string[];
}): ReviewGate {
  const remotesOf = options.remotesOf ?? remoteUrls;
  return {
    async check(request) {
      const workspace = options.workspaceOf(request);
      const absolute = isAbsolute(request.repoPath)
        ? resolve(request.repoPath)
        : resolve(workspace, request.repoPath);
      const path = relative(workspace, absolute) || '.';
      if (path.startsWith('..') || isAbsolute(path)) {
        return refuse(`${request.repoPath} is outside this fork's workspace.`);
      }
      const reviewed = request.doneScan.repos.find((repo) => repo.path === path);
      if (!reviewed || reviewed.head === null) {
        return refuse(`The factory run reached Done with no repository at ${path}.`);
      }
      if (!reviewed.clean) {
        return refuse(
          `${path} had uncommitted changes at Done, so its commits aren't what the Reviewer approved. Commit everything and run the factory again.`,
        );
      }
      const candidates = [
        ...new Set(remotesOf(join(workspace, path)).flatMap((url) => hostedRepository(url) ?? [])),
      ];
      if (candidates.length === 0) {
        return refuse(`${path} has no remote on the git host.`);
      }
      for (const repository of candidates) {
        const pull = await options.host.pullRequest(repository, request.pullRequest);
        if (!pull || pull.repository.toLowerCase() !== repository) continue;
        if (pull.headSha !== reviewed.head) {
          return refuse(
            `Pull request #${request.pullRequest} is at ${pull.headSha.slice(0, 12)}, but the review approved ${reviewed.head.slice(0, 12)}. Push exactly the reviewed head, or run the factory again.`,
          );
        }
        await options.host.postPassingCheck(
          repository,
          pull.headSha,
          `A factory run's Reviewer approved ${pull.headSha} with no finding open.`,
        );
        return { posted: true, sha: pull.headSha, repository };
      }
      return refuse(
        `None of ${path}'s remotes (${candidates.join(', ')}) has pull request #${request.pullRequest}.`,
      );
    },
  };
}

// Without the review App the gate refuses at once, saying what to set up.
export const unconfiguredGate = (configPath: string): ReviewGate => ({
  check: async () =>
    refuse(
      `This runner has no review credential configured: add "reviewApp" to ${configPath} and restart the daemon. See docs/runner.md.`,
    ),
});

const apiHeaders = (token: string) => ({
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28',
});

// The git host as the review App sees it: a fresh installation token for each check, made with
// the App's key, which only this process reads.
export function reviewAppHost(
  app: ReviewAppConfig,
  fetchImplementation: typeof fetch = fetch,
): GitHost {
  const token = async () => {
    const jwt = appJwt(app.appId, readFileSync(app.file, 'utf8'));
    const response = await fetchImplementation(
      `https://api.github.com/app/installations/${app.installationId}/access_tokens`,
      { method: 'POST', headers: apiHeaders(jwt), signal: AbortSignal.timeout(30_000) },
    );
    const body = (await response.json().catch(() => ({}))) as { token?: string; message?: string };
    if (!response.ok || !body.token) {
      throw new Error(
        `The review App got no token: ${response.status} ${body.message ?? ''}`.trim(),
      );
    }
    return body.token;
  };
  return {
    async pullRequest(repository, number) {
      const response = await fetchImplementation(
        `https://api.github.com/repos/${repository}/pulls/${number}`,
        { headers: apiHeaders(await token()), signal: AbortSignal.timeout(30_000) },
      );
      if (response.status === 404) return null;
      if (!response.ok)
        throw new Error(`The git host answered ${response.status} for the pull request.`);
      const pull = (await response.json()) as {
        head: { sha: string };
        base: { repo: { full_name: string } };
      };
      return { headSha: pull.head.sha, repository: pull.base.repo.full_name };
    },
    async postPassingCheck(repository, sha, summary) {
      const response = await fetchImplementation(
        `https://api.github.com/repos/${repository}/check-runs`,
        {
          method: 'POST',
          headers: { ...apiHeaders(await token()), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: reviewCheckName,
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            output: { title: 'Approved by the factory review', summary },
          }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) throw new Error(`The git host refused the check: ${response.status}.`);
    },
  };
}
