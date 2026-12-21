import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Credential } from '../src/access-config.js';
import {
  githubHostKeys,
  refreshTokenFiles,
  removeCredentialFiles,
  removeLeftoverCredentials,
  writeCredentialFiles,
} from '../src/credential-files.js';

const fingerprint = (key: string) =>
  `SHA256:${createHash('sha256')
    .update(Buffer.from(key.split(' ')[1]!, 'base64'))
    .digest('base64')
    .replace(/=+$/, '')}`;

describe("GitHub's host keys", () => {
  it('match the fingerprints GitHub publishes', () => {
    // From docs.github.com, "GitHub's SSH key fingerprints".
    expect(githubHostKeys.map(fingerprint)).toEqual([
      'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU',
      'SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM',
      'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s',
    ]);
  });
});

describe("a coding container's credential folder", () => {
  const root = mkdtempSync(join(tmpdir(), 'credential-files-'));
  const token = join(root, 'token');
  const key = join(root, 'key');
  writeFileSync(token, 'github_pat_test', { mode: 0o600 });
  writeFileSync(key, 'ssh key', { mode: 0o600 });
  const rule = (pattern: string) => ({ pattern, private: false, hidden: false });
  const credentials: Credential[] = [
    {
      name: 'GitHub token',
      type: 'token',
      file: token,
      username: 'x-access-token',
      hosts: [rule('github.com:443'), rule('git.example.com:8443')],
      knownHosts: [],
      hidden: false,
    },
    {
      name: 'Home git',
      type: 'ssh-key',
      file: key,
      username: 'x-access-token',
      hosts: [rule('git.home.example.com:2222')],
      knownHosts: ['[git.home.example.com]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest'],
      hidden: false,
    },
  ];
  const folder = join(root, 'credentials');
  writeCredentialFiles(folder, credentials);
  const read = (name: string) => readFileSync(join(folder, name), 'utf8');

  it('holds copies of the secrets only the owner can read, and the config using them', () => {
    expect(readdirSync(folder).sort()).toEqual([
      'connect.mjs',
      'credential-0.token',
      'credential-1.key',
      'gitconfig',
      'known_hosts',
      'ssh_config',
    ]);
    expect(read('credential-0.token')).toBe('github_pat_test');
    for (const name of readdirSync(folder)) {
      expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
    }
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it('gives git each token for its own hosts only, through a helper', () => {
    const gitconfig = read('gitconfig');
    expect(gitconfig).toContain('sshCommand = ssh -F /credentials/ssh_config');
    expect(gitconfig).toContain('[credential "https://github.com"]');
    expect(gitconfig).toContain('[credential "https://git.example.com:8443"]');
    expect(gitconfig).toContain('password=$(cat /credentials/credential-0.token)');
    expect(gitconfig).not.toContain('github_pat_test');
    expect(gitconfig).not.toContain('git.home.example.com');
  });

  it('makes git ignore inode changes, which the shared workspace folder makes after each rewrite', () => {
    const checkStat = execFileSync(
      'git',
      ['config', '--file', join(folder, 'gitconfig'), 'core.checkStat'],
      { encoding: 'utf8' },
    );
    expect(checkStat.trim()).toBe('minimal');
  });

  it('sends SSH through the proxy, checking host keys against the ones given', () => {
    const sshConfig = read('ssh_config');
    expect(sshConfig).toContain(
      'Host git.home.example.com\n  Port 2222\n  User git\n  IdentityFile /credentials/credential-1.key\n  IdentitiesOnly yes',
    );
    expect(sshConfig).toContain('StrictHostKeyChecking yes');
    expect(sshConfig).toContain('ProxyCommand node --no-warnings /credentials/connect.mjs %h %p');
    const knownHosts = read('known_hosts');
    expect(knownHosts).toContain(`github.com ${githubHostKeys[0]}`);
    expect(knownHosts).toContain(`[ssh.github.com]:443 ${githubHostKeys[0]}`);
    expect(knownHosts).toContain('[git.home.example.com]:2222 ssh-ed25519');
  });

  it('is removed with the container, the copies with it', () => {
    removeCredentialFiles(folder);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(token)).toBe(true);
  });

  it('is removed at the start for every fork, when a runner stopped without cleaning up', () => {
    const forksPath = join(root, 'forks');
    const left = join(forksPath, 'fork_000000000a', 'credentials');
    writeCredentialFiles(left, credentials);
    removeLeftoverCredentials(forksPath, (forkId) => join(forksPath, forkId, 'credentials'));
    expect(existsSync(left)).toBe(false);
    expect(existsSync(join(forksPath, 'fork_000000000a'))).toBe(true);
  });
});

describe('a GitHub App and a signing key in the credential folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'credential-files-app-'));
  const pem = join(root, 'app.pem');
  const signingKey = join(root, 'signing-key');
  writeFileSync(pem, 'the App key', { mode: 0o600 });
  writeFileSync(signingKey, 'the signing key', { mode: 0o600 });
  const rule = (pattern: string) => ({ pattern, private: false, hidden: false });
  const credentials: Credential[] = [
    {
      name: 'Forks App',
      type: 'github-app',
      file: pem,
      username: 'x-access-token',
      hosts: [rule('github.com:443'), rule('api.github.com:443')],
      knownHosts: [],
      hidden: false,
      app: { appId: '1', installationId: '2' },
    },
    {
      name: 'Signing',
      type: 'signing',
      file: signingKey,
      username: 'x-access-token',
      hosts: [],
      knownHosts: [],
      hidden: false,
      committer: { name: 'Ada Lovelace', email: 'ada@example.com' },
    },
  ];
  let token = 'ghs_first';
  const folder = join(root, 'credentials');
  writeCredentialFiles(folder, credentials, () => token);
  const read = (name: string) => readFileSync(join(folder, name), 'utf8');

  it("holds the App's token, never its key", () => {
    expect(readdirSync(folder).sort()).toEqual([
      'connect.mjs',
      'credential-1.key',
      'gitconfig',
      'github-token',
      'known_hosts',
      'ssh_config',
    ]);
    expect(read('github-token')).toBe('ghs_first\n');
    for (const name of readdirSync(folder)) expect(read(name)).not.toContain('the App key');
  });

  it("gives git the App's token for GitHub, and signs commits and tags with the signing key", () => {
    const gitconfig = read('gitconfig');
    expect(gitconfig).toContain('[credential "https://github.com"]');
    expect(gitconfig).toContain('[credential "https://api.github.com"]');
    expect(gitconfig).toContain('password=$(cat /credentials/github-token)');
    expect(gitconfig).toContain('signingkey = /credentials/credential-1.key');
    expect(gitconfig).toContain('\tname = "Ada Lovelace"\n\temail = ada@example.com');
    expect(gitconfig).toContain('[gpg]\n\tformat = ssh');
    expect(gitconfig).toContain('[commit]\n\tgpgsign = true');
    expect(gitconfig).toContain('[tag]\n\tgpgsign = true');
  });

  it('signs nothing without a signing key', () => {
    const plain = join(root, 'plain');
    writeCredentialFiles(plain, [credentials[0]!], () => token);
    expect(readFileSync(join(plain, 'gitconfig'), 'utf8')).not.toMatch(/gpgsign|signingkey/);
    removeCredentialFiles(plain);
  });

  it('replaces the token in a running container, until the container ends', () => {
    token = 'ghs_second';
    refreshTokenFiles(() => token);
    expect(read('github-token')).toBe('ghs_second\n');
    refreshTokenFiles(() => {
      throw new Error('GitHub is down');
    });
    expect(read('github-token')).toBe('ghs_second\n');
    removeCredentialFiles(folder);
    refreshTokenFiles(() => 'ghs_third');
    expect(existsSync(folder)).toBe(false);
  });

  it('fails before writing anything when the App has no token', () => {
    const failed = join(root, 'failed');
    expect(() =>
      writeCredentialFiles(failed, credentials, () => {
        throw new Error('no token: GitHub refused');
      }),
    ).toThrow('GitHub refused');
    expect(existsSync(failed)).toBe(false);
  });
});
