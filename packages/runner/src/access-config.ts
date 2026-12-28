import { createPrivateKey } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  credentialNamePattern,
  credentialTypes,
  type CredentialType,
  isHostPort,
  matchesHostPattern,
  splitHostPort,
} from '@chat-explorer/shared/network.js';

// One entry of the runner's host ceiling, or a host a credential is paired with. `pattern` is a
// host:port, or in the ceiling *.domain:port for every name under a domain.
export interface HostRule {
  pattern: string;
  // The proxy lets it resolve to an address on your own network, such as a git server at home.
  private: boolean;
  // Left out of the capabilities report and masked in the proxy logs.
  hidden: boolean;
}

export interface Credential {
  name: string;
  type: CredentialType;
  // The secret, readable by its owner only.
  file: string;
  // What git sends as the user name with a token.
  username: string;
  hosts: HostRule[];
  // Host keys for SSH, as known_hosts lines, besides the ones the runner knows itself.
  knownHosts: string[];
  hidden: boolean;
  // A GitHub App's ids: the runner signs in as the App with the key in `file`, and gives the
  // container short-lived installation tokens, never the key.
  app?: { appId: string; installationId: string };
  // Who commits signed with a signing key are made by. GitHub shows them as Verified when this email
  // belongs to the account the key is added to.
  committer?: { name: string; email: string };
}

// A GitHub App's token works for git over HTTPS and for GitHub's API, the hosts gh uses.
export const githubAppHosts = ['github.com:443', 'api.github.com:443'];

export interface AccessConfig {
  // The hosts a fork may be allowed besides its credentials' own; null allows any public host.
  allowedHosts: HostRule[] | null;
  credentials: Credential[];
}

const knownHostPattern =
  /^[^\s#]+ (ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,2}$/;

// How known_hosts and ssh name a host: plain on port 22, [host]:port otherwise.
export const knownHostsName = (hostPort: string) => {
  const { host, port } = splitHostPort(hostPort);
  return port === 22 ? host : `[${host}]:${port}`;
};

export const matchesRule = (rule: HostRule, hostPort: string) =>
  matchesHostPattern(rule.pattern, hostPort);

export const expandHome = (path: string) =>
  path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;

// A file only its owner may change, as the ceilings and secrets must be.
export function checkOwnedFile(path: string, what: string, options: { secret: boolean }) {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new AccessConfigError(`${what}: ${path} does not exist.`);
  }
  if (!stats.isFile()) throw new AccessConfigError(`${what}: ${path} is not a file.`);
  if (process.getuid && stats.uid !== process.getuid()) {
    throw new AccessConfigError(`${what}: ${path} belongs to another user.`);
  }
  const forbidden = options.secret ? 0o077 : 0o022;
  if ((stats.mode & forbidden) !== 0) {
    const fix = options.secret ? 'chmod 600' : 'chmod go-w';
    throw new AccessConfigError(
      `${what}: ${path} can be ${options.secret ? 'read' : 'changed'} by other users. Run: ${fix} "${path}"`,
    );
  }
}

export class AccessConfigError extends Error {}

function hostRules(value: unknown, where: string, wildcards: boolean): HostRule[] {
  if (!Array.isArray(value)) throw new AccessConfigError(`${where} must be a list of hosts.`);
  return value.map((entry: unknown) => {
    const rule =
      typeof entry === 'string'
        ? { host: entry, private: false, hidden: false }
        : (entry as { host?: unknown; private?: unknown; hidden?: unknown } | null);
    const host = rule?.host;
    const exact = typeof host === 'string' && isHostPort(host);
    const wildcard =
      wildcards && typeof host === 'string' && host.startsWith('*.') && isHostPort(host.slice(2));
    if (!exact && !wildcard) {
      throw new AccessConfigError(
        `${where}: ${JSON.stringify(entry)} is not a host:port${wildcards ? ' or *.domain:port' : ''}, or { "host": ..., "private": true, "hidden": true }.`,
      );
    }
    const flag = (name: 'private' | 'hidden') => {
      const flagValue = rule?.[name] ?? false;
      if (typeof flagValue !== 'boolean') {
        throw new AccessConfigError(`${where}: "${name}" of ${host} must be true or false.`);
      }
      return flagValue;
    };
    const hidden = flag('hidden');
    if (wildcard && hidden) {
      throw new AccessConfigError(`${where}: ${host} can't be hidden, only a single host can.`);
    }
    return { pattern: host as string, private: flag('private'), hidden };
  });
}

// The parts of `coding` that say what a fork may reach and with which credentials. The backend can
// pick among them, never add to them.
export function readAccessConfig(
  coding: { allowedHosts?: unknown; credentials?: unknown } | undefined,
  path: string,
  knowsHostKey: (hostPort: string) => boolean,
): AccessConfig {
  const allowedHosts =
    coding?.allowedHosts === undefined
      ? null
      : hostRules(coding.allowedHosts, `coding.allowedHosts in ${path}`, true);
  const entries = coding?.credentials ?? [];
  if (!Array.isArray(entries)) {
    throw new AccessConfigError(`coding.credentials in ${path} must be a list.`);
  }
  const names = new Set<string>();
  const credentials = entries.map((entry: unknown): Credential => {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const name = raw.name;
    if (typeof name !== 'string' || !credentialNamePattern.test(name)) {
      throw new AccessConfigError(
        `Each entry of coding.credentials in ${path} needs a "name" of letters, digits, spaces, dots, dashes or underscores.`,
      );
    }
    const where = `Credential "${name}" in ${path}`;
    if (names.has(name)) throw new AccessConfigError(`${where} appears twice.`);
    names.add(name);
    const type = raw.type as CredentialType;
    if (!credentialTypes.includes(type)) {
      throw new AccessConfigError(
        `${where}: "type" must be ${credentialTypes.map((name) => `"${name}"`).join(', ')}.`,
      );
    }
    if (typeof raw.file !== 'string' || !isAbsolute(expandHome(raw.file))) {
      throw new AccessConfigError(`${where}: "file" must be a full path, or start with ~/.`);
    }
    const file = expandHome(raw.file);
    checkOwnedFile(file, where, { secret: true });
    const secret = readFileSync(file, 'utf8');
    let app: Credential['app'];
    let committer: Credential['committer'];
    if (type === 'github-app') {
      const id = (field: 'appId' | 'installationId') => {
        const value = raw[field];
        if (!/^\d{1,20}$/.test(String(value ?? ''))) {
          throw new AccessConfigError(`${where}: "${field}" must be the number GitHub shows.`);
        }
        return String(value);
      };
      app = { appId: id('appId'), installationId: id('installationId') };
      try {
        createPrivateKey(secret);
      } catch {
        throw new AccessConfigError(
          `${where}: ${file} is not a private key. Use the .pem file GitHub made for the App.`,
        );
      }
    }
    if (type === 'signing') {
      if (!/^-----BEGIN OPENSSH PRIVATE KEY-----/.test(secret.trim())) {
        throw new AccessConfigError(
          `${where}: ${file} is not an SSH private key, as ssh-keygen makes them.`,
        );
      }
      if (raw.hosts !== undefined) {
        throw new AccessConfigError(
          `${where}: a signing key reaches no host, so it has no "hosts".`,
        );
      }
      const given = (raw.committer ?? null) as { name?: unknown; email?: unknown } | null;
      if (given !== null) {
        const name = given.name;
        const email = given.email;
        if (typeof name !== 'string' || !/^[^\n"<>\\]{1,100}$/.test(name)) {
          throw new AccessConfigError(`${where}: "committer.name" is not a valid name.`);
        }
        if (typeof email !== 'string' || !/^[^\s@"<>]+@[^\s@"<>]+$/.test(email)) {
          throw new AccessConfigError(`${where}: "committer.email" is not an email address.`);
        }
        committer = { name, email };
      }
    }
    const username = type === 'github-app' ? 'x-access-token' : (raw.username ?? 'x-access-token');
    if (typeof username !== 'string' || !/^[\w.@-]{1,64}$/.test(username)) {
      throw new AccessConfigError(`${where}: "username" is not a valid user name.`);
    }
    const hosts =
      type === 'signing'
        ? []
        : hostRules(
            raw.hosts ?? (type === 'github-app' ? githubAppHosts : undefined),
            `${where}, "hosts"`,
            false,
          );
    if (hosts.length === 0 && type !== 'signing') {
      throw new AccessConfigError(`${where}: "hosts" is empty.`);
    }
    const knownHosts = raw.knownHosts ?? [];
    if (
      !Array.isArray(knownHosts) ||
      knownHosts.some((line) => typeof line !== 'string' || !knownHostPattern.test(line))
    ) {
      throw new AccessConfigError(
        `${where}: "knownHosts" must be a list of known_hosts lines, such as the output of ssh-keyscan.`,
      );
    }
    if (type === 'ssh-key') {
      const listed = (hostPort: string) =>
        knownHosts.some((line: string) =>
          line.split(' ')[0]!.split(',').includes(knownHostsName(hostPort)),
        );
      const unknown = hosts.find((rule) => !knowsHostKey(rule.pattern) && !listed(rule.pattern));
      if (unknown) {
        const { host, port } = splitHostPort(unknown.pattern);
        throw new AccessConfigError(
          `${where}: no host key for ${unknown.pattern}, so SSH would refuse it. Run: ssh-keyscan -p ${port} ${host}, check the key's fingerprint with whoever runs the server, and add the line to "knownHosts".`,
        );
      }
    }
    const hidden = raw.hidden ?? false;
    if (typeof hidden !== 'boolean')
      throw new AccessConfigError(`${where}: "hidden" must be true or false.`);
    return {
      name,
      type,
      file,
      username,
      hosts,
      knownHosts,
      hidden,
      ...(app ? { app } : {}),
      ...(committer ? { committer } : {}),
    };
  });
  return { allowedHosts, credentials };
}
