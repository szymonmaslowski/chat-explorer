import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GateRequest } from '@chat-explorer/shared/factory.js';
import {
  hostedRepository,
  reviewAppHost,
  reviewGate,
  type GitHost,
} from '../src/factory/review-gate.js';

const reviewed = 'a'.repeat(40);

// A git host with one pull request, #7 in owner/app, at `headSha`; it records the checks posted.
function fakeHost(headSha = reviewed) {
  const posted: { repository: string; sha: string }[] = [];
  const host: GitHost = {
    pullRequest: async (repository, number) =>
      repository === 'owner/app' && number === 7 ? { headSha, repository: 'Owner/App' } : null,
    postPassingCheck: async (repository, sha) => {
      posted.push({ repository, sha });
    },
  };
  return { host, posted };
}

const defaultRemotes = ['git@github.com:someone/fork.git', 'https://github.com/owner/app.git'];

const request = (
  extra: Partial<GateRequest> = {},
  clean = true,
  remotes = defaultRemotes,
): GateRequest => ({
  id: 'gate_1',
  forkId: 'fork_1',
  explorationId: 'chat_1',
  pullRequest: 7,
  repoPath: 'app',
  doneScan: {
    snapshot: 'b'.repeat(40),
    repos: [
      {
        path: 'app',
        head: reviewed,
        base: null,
        clean,
        uncommitted: clean ? null : 'f'.repeat(64),
        remotes,
      },
    ],
    removed: [],
    takenAt: 0,
  },
  ...extra,
});

function setup(options: { headSha?: string } = {}) {
  const { host, posted } = fakeHost(options.headSha);
  const gate = reviewGate({ host, workspaceOf: () => '/work/fork_1' });
  return { gate, posted };
}

describe('the review gate', () => {
  it('posts the check on the reviewed head when all three checks hold', async () => {
    const { gate, posted } = setup();

    const verdict = await gate.check(request());

    expect(verdict).toEqual({ posted: true, sha: reviewed, repository: 'owner/app' });
    expect(posted).toEqual([{ repository: 'owner/app', sha: reviewed }]);
  });

  it('takes the repository path absolute too, inside the workspace', async () => {
    const { gate } = setup();

    expect(await gate.check(request({ repoPath: '/work/fork_1/app' }))).toMatchObject({
      posted: true,
    });
  });

  it.each([
    [
      'no remote recorded at Done is the pull request repository',
      {},
      request({}, true, ['https://github.com/other/app.git']),
    ],
    ['the repository was dirty at Done', {}, request({}, false)],
    ['the head moved after Done', { headSha: 'c'.repeat(40) }, request()],
    ['the path is not a reviewed repository', {}, request({ repoPath: 'docs' })],
    ['the path leaves the workspace', {}, request({ repoPath: '../fork_2/app' })],
  ])('refuses, posting nothing, when %s', async (_case, options, gateRequest) => {
    const { gate, posted } = setup(options);

    const verdict = await gate.check(gateRequest);

    expect(verdict).toMatchObject({ posted: false, reason: expect.any(String) });
    expect(posted).toEqual([]);
  });
});

describe("a remote's repository on the git host", () => {
  it.each([
    ['https://github.com/Owner/App.git', 'owner/app'],
    ['https://x-access-token@github.com/owner/app', 'owner/app'],
    ['git@github.com:owner/app.git', 'owner/app'],
    ['ssh://git@ssh.github.com:443/owner/app.git', 'owner/app'],
    ['https://gitlab.com/owner/app.git', null],
    ['https://github.com.evil.example/owner/app.git', null],
  ])('reads %s as %s', (url, repository) => {
    expect(hostedRepository(url)).toBe(repository);
  });
});

describe("the review App's git host", () => {
  it('makes one installation token for a check and uses it for both calls', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(mkdtempSync(join(tmpdir(), 'review-app-')), 'key.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const asked: string[] = [];
    const fakeFetch = (async (url: string) => {
      asked.push(new URL(url).pathname);
      if (url.endsWith('/access_tokens')) {
        const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
        return Response.json({ token: 'installation-token', expires_at: expiresAt });
      }
      if (url.endsWith('/pulls/7')) {
        return Response.json({
          head: { sha: reviewed },
          base: { repo: { full_name: 'owner/app' } },
        });
      }
      return Response.json({}, { status: 201 });
    }) as typeof fetch;
    const gate = reviewGate({
      host: reviewAppHost({ appId: '1', installationId: '2', file: keyFile }, fakeFetch),
      workspaceOf: () => '/work/fork_1',
    });

    const verdict = await gate.check(request());

    expect(verdict).toMatchObject({ posted: true });
    expect(asked.filter((path) => path.endsWith('/access_tokens'))).toHaveLength(1);
    rmSync(join(keyFile, '..'), { recursive: true, force: true });
  });
});
