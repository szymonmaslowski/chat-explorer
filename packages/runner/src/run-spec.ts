import { prefixedIdPattern } from '@chat-explorer/shared/ids.js';
import { claudeModels } from '@chat-explorer/shared/models.js';
import {
  credentialTypeLabels,
  isHostPort,
  maxAllowedHosts,
  maxCredentials,
  networkHosts,
  registryNames,
  type ForkNetwork,
} from '@chat-explorer/shared/network.js';
import type { Lease, RunContext } from '@chat-explorer/shared/protocol.js';
import { matchesRule } from './access-config.js';
import { noHosts, type EngineRunSpec, type HostPolicy } from './engine.js';
import type { RunnerConfig } from './runner-config.js';

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A job the runner will not run, with the reason to show in the fork.
export class RunRefusedError extends Error {}

function refuse(reason: string): never {
  throw new RunRefusedError(reason);
}

// What a coding fork's container may reach and with which credentials, from the fork's settings
// checked against the runner's config. Entries go into the proxy's policy, so anything but a plain
// host:port is refused, and so is a host or credential the runner's config doesn't offer.
export function checkedAccess(network: ForkNetwork, config: RunnerConfig) {
  const { hosts, registries, credentials: names } = network ?? {};
  const knownRegistries =
    Array.isArray(registries) && registries.every((name) => registryNames.includes(name));
  const validNames =
    Array.isArray(names) &&
    names.length <= maxCredentials &&
    names.every((name) => typeof name === 'string');
  if (!knownRegistries || !validNames || !Array.isArray(hosts) || hosts.length > maxAllowedHosts) {
    refuse("The fork's allowed hosts are not valid.");
  }
  const invalid = hosts.find((host) => typeof host !== 'string' || !isHostPort(host));
  if (invalid !== undefined) {
    refuse(`The allowed host ${JSON.stringify(invalid)} is not a host:port.`);
  }
  const { allowedHosts: ceiling, credentials: offered } = config.coding;
  const credentials = names.map(
    (name) =>
      offered.find((credential) => credential.name === name) ??
      refuse(
        `The credential "${name}" is not in this runner's config. Add it under coding.credentials in ${config.path} and restart the daemon.`,
      ),
  );
  for (const type of ['github-app', 'signing'] as const) {
    if (credentials.filter((credential) => credential.type === type).length > 1) {
      refuse(
        `A fork can use one ${credentialTypeLabels[type]} at a time. Untick all but one under Credentials in its settings.`,
      );
    }
  }
  const requested = networkHosts({ hosts, registries });
  const ceilingRules = (hostPort: string) =>
    ceiling?.filter((rule) => matchesRule(rule, hostPort)) ?? [];
  const outside = ceiling && requested.find((hostPort) => ceilingRules(hostPort).length === 0);
  if (outside) {
    refuse(
      `This runner doesn't allow ${outside}. To allow it, add it to coding.allowedHosts in ${config.path} and restart the daemon.`,
    );
  }
  const credentialRules = credentials.flatMap((credential) => credential.hosts);
  const allHosts = [...new Set([...requested, ...credentialRules.map((rule) => rule.pattern)])];
  const rulesOf = (hostPort: string) => [
    ...ceilingRules(hostPort),
    ...credentialRules.filter((rule) => rule.pattern === hostPort),
  ];
  const everyRule = [...(ceiling ?? []), ...offered.flatMap((credential) => credential.hosts)];
  const policy: HostPolicy = {
    hosts: allHosts,
    privateHosts: allHosts.filter((hostPort) => rulesOf(hostPort).some((rule) => rule.private)),
    hiddenHosts: [...new Set(everyRule.filter((rule) => rule.hidden).map((rule) => rule.pattern))],
  };
  return { network: policy, credentials };
}

// What a factory phase may reach besides the model: the package registries, as far as the
// runner's host ceiling allows them, and nothing else. The git host's entry isn't a registry, and a
// phase never reaches the git host: it lands nothing, and pushes only through the fork.
export function phaseNetwork(config: RunnerConfig): HostPolicy {
  const { allowedHosts: ceiling } = config.coding;
  const registries = registryNames.filter((name) => name !== 'github');
  const registryHosts = networkHosts({ hosts: [], registries });
  const hosts = ceiling
    ? registryHosts.filter((hostPort) => ceiling.some((rule) => matchesRule(rule, hostPort)))
    : registryHosts;
  const everyRule = [...(ceiling ?? []), ...config.coding.credentials.flatMap((c) => c.hosts)];
  return {
    hosts,
    privateHosts: [],
    hiddenHosts: [...new Set(everyRule.filter((rule) => rule.hidden).map((rule) => rule.pattern))],
  };
}

// The fork whose folder holds the session the lease's fork resumes, checked like the fork's own id,
// as it names a folder too; null when the fork has its session already. The copy comes before the
// run's spec is checked, so the fork's own id and the session id, which name the copy's paths, are
// checked here too.
export function checkedCopySource(lease: Lease) {
  const source = lease.sessionId ? (lease.sessionCopyFrom ?? null) : null;
  if (source === null) return null;
  if (!prefixedIdPattern.test(source)) {
    throw new RunRefusedError('The fork to copy the session from is not valid.');
  }
  if (!prefixedIdPattern.test(lease.forkId)) throw new RunRefusedError('The fork id is not valid.');
  if (!sessionIdPattern.test(lease.sessionId!)) {
    throw new RunRefusedError('The session id is not valid.');
  }
  return source;
}

// The engine's spec, built only from the fields the runner knows and checked against its own
// config. Ids end up in folder paths and container names, so a backend that sends anything else,
// even by mistake, gets a refusal instead of a path outside the runner's folders.
export function checkedRunSpec(input: {
  lease: Lease;
  context: RunContext;
  sessionId: string;
  toolsUrl: string;
  config: RunnerConfig;
}): EngineRunSpec {
  const { lease, context, sessionId, config } = input;
  if (!prefixedIdPattern.test(lease.forkId)) throw new RunRefusedError('The fork id is not valid.');
  if (!prefixedIdPattern.test(lease.explorationId)) {
    throw new RunRefusedError('The chat id is not valid.');
  }
  if (!sessionIdPattern.test(sessionId)) throw new RunRefusedError('The session id is not valid.');
  const cutAtEntryId = lease.sessionId ? (lease.cutAtEntryId ?? null) : null;
  if (cutAtEntryId !== null && !sessionIdPattern.test(cutAtEntryId)) {
    throw new RunRefusedError('The entry to cut the session at is not valid.');
  }
  if (!claudeModels.includes(context.model)) {
    throw new RunRefusedError(`This runner does not know the model ${context.model}.`);
  }
  if (context.coding !== true && context.coding !== false) {
    throw new RunRefusedError('The coding switch is not valid.');
  }
  if (context.coding && !config.coding.enabled) {
    throw new RunRefusedError(
      `Coding is turned on for this fork, but this runner does not allow it. To allow it, set "coding": { "enabled": true } in ${config.path} and restart the daemon.`,
    );
  }
  return {
    forkId: lease.forkId,
    explorationId: lease.explorationId,
    model: context.model,
    sessionId,
    resume: lease.sessionId !== null,
    cutAtEntryId,
    coding: context.coding,
    workspaceReadOnly: context.coding && context.workspaceReadOnly === true,
    ...(context.coding
      ? checkedAccess(context.network, config)
      : { network: noHosts, credentials: [] }),
    systemPrompt: context.systemPrompt,
    toolsUrl: input.toolsUrl,
    toolsToken: lease.toolsToken,
  };
}
