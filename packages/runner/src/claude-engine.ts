import type { ContainerExit } from '@chat-explorer/shared/factory.js';
import type { CompletionModel } from '@chat-explorer/shared/models.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseClaudeStreamLine, streamUserMessage } from './claude-stream.js';
import { copySessionFile, lastEntryId, sessionFile } from './claude-sessions.js';
import { randomBytes } from 'node:crypto';
import { runtime, type ContainerRuntime } from './container-runtime.js';
import { inspectAndRemove, removeContainer } from './factory/phase-exit.js';
import {
  credentialsMount,
  githubTokenFile,
  removeCredentialFiles,
  type TokenSource,
  writeCredentialFiles,
} from './credential-files.js';
import {
  keepEgressRunning,
  openEgressPass,
  sandboxArguments,
  writeModelToken,
  type EgressPass,
} from './egress.js';
import { checkedScan, headFromFiles } from './factory/checked-scan.js';
import {
  noHosts,
  type Engine,
  type EngineEvent,
  type EngineRun,
  type EngineRunSpec,
  type HostPolicy,
  type PhaseRunSpec,
  type ScanRequest,
} from './engine.js';
import type { ContainerLimits } from './runner-config.js';

export interface ClaudeEnginePaths {
  // Per fork: its working folder and its Claude Code sessions, kept between containers.
  forksPath: string;
  // A coding fork works in its own folder here instead, per chat and fork.
  workspacesPath: string;
  // Uploads, readable by the engine at the same path as on the host.
  filesPath: string;
  // The egress proxy's policies and logs.
  egressPath: string;
}

export interface ClaudeEngineOptions extends ClaudeEnginePaths {
  // Read for each container, so runs move to a newer image once it is built.
  image: () => string;
  // The daemon's port, which names the egress proxy the engine goes out through.
  port: number;
  // The daemon's tools listener, the only daemon port the proxy lets a container reach.
  toolsPort: number;
  // From the runner's config: a coding fork's container gets these instead of the chat limits.
  codingLimits: ContainerLimits;
  oauthToken: () => string;
  // The current token of each GitHub App credential, for the containers that use one.
  githubToken?: TokenSource;
  // Gets a token for these GitHub App credentials when they have none fit to use.
  ensureGitHubTokens?: (names: string[]) => Promise<void>;
  // What runs the containers; the runner's own unless a test gives another.
  runtime?: ContainerRuntime;
}

const containerHome = '/home/agent';
const mcpServerName = 'chat';
// `claude -p` ignores SIGTERM at times, so a stop that is not answered escalates.
const killAfterMs = 5_000;

export const containerName = (forkId: string) => `chat-explorer-run-${forkId}`;

// The session folder stays under the runner's folder for every fork, outside any workspace, so the
// agent cannot reach it through a workspace mount or an editor.
export const forkFolders = (
  paths: ClaudeEnginePaths,
  spec: Pick<EngineRunSpec, 'forkId' | 'explorationId' | 'coding'>,
) => ({
  work: spec.coding
    ? join(paths.workspacesPath, spec.explorationId, spec.forkId)
    : join(paths.forksPath, spec.forkId, 'work'),
  sessions: join(paths.forksPath, spec.forkId, 'claude-projects'),
  // Written for each coding container and removed when it ends.
  credentials: join(paths.forksPath, spec.forkId, 'credentials'),
});

// A fork's factory folders, beside its own and outside any workspace: the phases' sessions, the
// Builder's signing key while it runs, the Reviewer's /tmp, and the shadow repository the scans
// snapshot the workspace in, which no agent's container ever mounts.
export const factoryFolders = (paths: ClaudeEnginePaths, forkId: string) => ({
  builderSessions: join(paths.forksPath, forkId, 'factory', 'builder-projects'),
  reviewerSessions: join(paths.forksPath, forkId, 'factory', 'reviewer-projects'),
  credentials: join(paths.forksPath, forkId, 'factory', 'credentials'),
  reviewerTmp: join(paths.forksPath, forkId, 'factory', 'reviewer-tmp'),
  shadow: join(paths.forksPath, forkId, 'factory', 'shadow.git'),
});

export const phaseContainerName = (forkId: string) => `chat-explorer-phase-${forkId}`;
export const scanContainerName = (forkId: string) => `chat-explorer-scan-${forkId}`;

const chatLimits: ContainerLimits = { memory: '2g', processes: 256, cpus: 2 };

type ContainerOptions = Omit<
  ClaudeEngineOptions,
  'oauthToken' | 'toolsPort' | 'githubToken' | 'ensureGitHubTokens'
>;

// The one `docker run` template: only these flags, filled from checked values. Nothing from a job
// is passed through as a flag. The work folder appears at the same absolute path inside, so Claude
// Code files the session under the project name it would use on the host.
export function containerArguments(spec: EngineRunSpec, options: ContainerOptions) {
  const folders = forkFolders(options, spec);
  const limits = spec.coding ? options.codingLimits : chatLimits;
  return [
    'run',
    '--interactive',
    '--rm',
    '--name',
    containerName(spec.forkId),
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(limits.processes),
    '--memory',
    limits.memory,
    ...(limits.cpus === undefined ? [] : ['--cpus', String(limits.cpus)]),
    // When Docker runs out of memory anyway, its kernel ends a coding process before the proxy or a
    // chat fork.
    ...(spec.coding ? ['--oom-score-adj', '500'] : []),
    '--env',
    'DISABLE_AUTOUPDATER=1',
    ...sandboxArguments(),
    // Node's own fetch ignores the proxy settings without this, so scripts Claude writes would fail.
    ...(spec.coding
      ? [
          '--env',
          'NODE_USE_ENV_PROXY=1',
          // There is no Docker inside, so this repository's container checks can't run there.
          '--env',
          'CHAT_EXPLORER_DOCKER_TESTS=0',
          '--env',
          `GIT_CONFIG_SYSTEM=${credentialsMount}/gitconfig`,
          '--volume',
          `${folders.credentials}:${credentialsMount}:ro`,
        ]
      : []),
    '--volume',
    `${folders.work}:${folders.work}${spec.workspaceReadOnly ? ':ro' : ''}`,
    '--workdir',
    folders.work,
    '--volume',
    `${folders.sessions}:${containerHome}/.claude/projects`,
    '--volume',
    `${options.filesPath}:${options.filesPath}:ro`,
    options.image(),
  ];
}

const chatTools = ['WebSearch', 'Read'];
const codingTools = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebSearch', 'TodoWrite'];

function shownHosts(network: HostPolicy) {
  const hidden = network.hosts.filter((host) => network.hiddenHosts.includes(host)).length;
  const shown = network.hosts.filter((host) => !network.hiddenHosts.includes(host));
  const list = [...shown, ...(hidden > 0 ? [`${hidden} more the user keeps unnamed`] : [])];
  return list.length > 0 ? list.join(', ') : 'none';
}

// Without a signing key git has no identity, and a commit made with one of its own can't be
// verified, so the fork asks for the key rather than inventing an identity.
const noSigningKey = ` This fork has no signing key, so git has no identity and can't sign. Before your first commit, ask the user to tick "Commit signing" under Credentials in this fork's settings and restart its container. Don't set user.name, user.email or a committer yourself, and don't commit with --no-gpg-sign: main accepts only verified commits.`;

function credentialsPrompt(spec: EngineRunSpec) {
  const signs = spec.credentials.some((credential) => credential.type === 'signing');
  if (spec.credentials.length === 0) {
    return `No credentials were given to this fork, so only public repositories can be cloned. SSH still goes through the proxy: git uses ${credentialsMount}/ssh_config by itself, and plain ssh needs -F ${credentialsMount}/ssh_config.${noSigningKey}`;
  }
  const listed = spec.credentials.map((credential) => {
    if (credential.type === 'signing') {
      return `- a key that signs your commits and tags: git signs them by itself, with the user as author and committer. Commit with plain git commit and end each message with the trailer "Co-Authored-By: Claude (${spec.forkId}) <noreply@anthropic.com>". Never set an author or committer (--author, user.name, user.email, -c user.*), and never pass --no-gpg-sign: GitHub verifies the signature against the committer, and main accepts only verified commits`;
    }
    const hosts = credential.hosts
      .filter((rule) => !rule.hidden)
      .map((rule) => rule.pattern)
      .join(', ');
    const kind = { token: 'a token', 'ssh-key': 'an SSH key', 'github-app': 'a GitHub App' }[
      credential.type
    ];
    return `- ${kind} for ${hosts || 'a host the user keeps unnamed'}`;
  });
  const githubApp = spec.credentials.some((credential) => credential.type === 'github-app')
    ? ` The GitHub App works for git over HTTPS and for gh, which reads its token from ${credentialsMount}/${githubTokenFile}: use HTTPS remotes (https://github.com/owner/repo), open pull requests with gh pr create, and turn on auto-merge with gh pr merge --auto --merge, so it merges once the user approves it. Never merge or approve a pull request yourself. The token is replaced every 30 minutes, so never copy it.`
    : '';
  return `The user gave this fork these credentials:
${listed.join('\n')}
git uses them by itself: tokens over HTTPS through a credential helper, SSH keys through ${credentialsMount}/ssh_config, with host keys checked against ${credentialsMount}/known_hosts. Plain ssh needs -F ${credentialsMount}/ssh_config.${githubApp}${signs ? '' : noSigningKey} Never print, copy or send a credential anywhere, and never turn off host key checking.`;
}

const codingPrompt = (workspace: string, spec: EngineRunSpec) => `

This fork is a coding fork. You run in a Linux container with Bash and file tools. Your workspace is ${workspace}: a real folder on the user's computer, kept between sessions, and the only folder that is. Work there: clone repositories into it or start projects in it, several side by side if needed.

Claude Code starts in the workspace, above any repository in it, so it doesn't load a repository's own instructions by itself. Before you work in a repository, read its AGENTS.md and CLAUDE.md, when it has them, and follow them.

The network goes out only through a proxy, over HTTPS or SSH, to the hosts the user allowed for this fork. At the start of this session those were: ${shownHosts(spec.network)}. A connection the proxy refuses fails with a 403 or "Blocked by the sandbox". When you need a host that isn't allowed, tell the user which host:port to add under the fork's allowed hosts in Chat settings. Don't try to get around the proxy.

The image has git, pnpm, Node, Python, make, g++ and Chromium. Run the e2e tests with CHAT_EXPLORER_CHROME already set (the Playwright config reads it), after pnpm build; don't download browsers. This container has no Docker, so CHAT_EXPLORER_DOCKER_TESTS=0 is set: tests that need Docker, such as Chat Explorer's own container checks, are skipped here, and the owner has them run before approving. When tests are skipped, name them in your report, so skipped isn't read as passed.

Commit your work on a branch as you go: after each change that builds, and always before you report. Never end a turn with uncommitted changes, since a turn can stop without warning, for example when the user restarts the runner, and uncommitted work is then left for someone else to find. If the work isn't finished when you report, commit it anyway with a message starting "WIP:" and say what is left.

To bring your work onto a newer main, use git rebase. If it conflicts, run git rebase --abort, say which files conflict, and leave the branch as it was. Never leave a rebase half done.

${credentialsPrompt(spec)}`;

function claudeArguments(spec: EngineRunSpec, options: ContainerOptions) {
  const mcpConfig = {
    mcpServers: {
      [mcpServerName]: {
        type: 'http',
        url: spec.toolsUrl,
        headers: { Authorization: `Bearer ${spec.toolsToken}` },
      },
    },
  };
  const tools = spec.coding ? codingTools : chatTools;
  const allowedTools = spec.coding
    ? [...codingTools, `mcp__${mcpServerName}`]
    : ['WebSearch', `Read(/${options.filesPath}/**)`, `mcp__${mcpServerName}`];
  return [
    'claude',
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    spec.model,
    spec.resume ? '--resume' : '--session-id',
    spec.sessionId,
    // The `=` form, so an entry id is never read as an option of its own. The flag is hidden from
    // `--help`; the image check (claude-session-check.ts) finds a version without it.
    ...(spec.resume && spec.cutAtEntryId
      ? ['--fork-session', `--resume-session-at=${spec.cutAtEntryId}`]
      : []),
    '--tools',
    tools.join(','),
    '--allowedTools',
    ...allowedTools,
    '--mcp-config',
    JSON.stringify(mcpConfig),
    '--strict-mcp-config',
    '--permission-prompts',
    'none',
    '--append-system-prompt',
    spec.coding
      ? spec.systemPrompt + codingPrompt(forkFolders(options, spec).work, spec)
      : spec.systemPrompt,
  ];
}

export const claudeDockerArguments = (spec: EngineRunSpec, options: ContainerOptions) => [
  ...containerArguments(spec, options),
  ...claudeArguments(spec, options),
];

const phasePrompts = {
  builder: readFileSync(new URL('../prompts/factory-builder.md', import.meta.url), 'utf8'),
  reviewer: readFileSync(new URL('../prompts/factory-reviewer.md', import.meta.url), 'utf8'),
};
const builderTools = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite'];
const reviewerTools = ['Bash', 'Read', 'Glob', 'Grep', 'TodoWrite'];

// A factory phase's container: the fork's workspace at its usual path, writable for the Builder
// and read-only for the Reviewer, who gets a /tmp of its own. No job tools, no MCP server at all,
// and no credential but the Builder's signing key.
export function phaseContainerArguments(spec: PhaseRunSpec, options: ContainerOptions) {
  const work = forkFolders(options, { ...spec, coding: true }).work;
  const folders = factoryFolders(options, spec.forkId);
  const limits = options.codingLimits;
  const builder = spec.role === 'builder';
  // No `--rm`: the runtime keeps the container once it stops, so the engine can read why, as when
  // it ran out of memory, and then removes it itself.
  return [
    'run',
    '--interactive',
    '--name',
    phaseContainerName(spec.forkId),
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(limits.processes),
    '--memory',
    limits.memory,
    ...(limits.cpus === undefined ? [] : ['--cpus', String(limits.cpus)]),
    '--oom-score-adj',
    '500',
    '--env',
    'DISABLE_AUTOUPDATER=1',
    ...sandboxArguments(),
    '--env',
    'NODE_USE_ENV_PROXY=1',
    '--env',
    'CHAT_EXPLORER_DOCKER_TESTS=0',
    ...(builder && spec.signing
      ? [
          '--env',
          `GIT_CONFIG_SYSTEM=${credentialsMount}/gitconfig`,
          '--volume',
          `${folders.credentials}:${credentialsMount}:ro`,
        ]
      : []),
    '--volume',
    `${work}:${work}${builder ? '' : ':ro'}`,
    ...(builder ? [] : ['--volume', `${folders.reviewerTmp}:/tmp`]),
    '--workdir',
    work,
    '--volume',
    `${builder ? folders.builderSessions : folders.reviewerSessions}:${containerHome}/.claude/projects`,
    options.image(),
  ];
}

export function phaseDockerArguments(spec: PhaseRunSpec, options: ContainerOptions) {
  const work = forkFolders(options, { ...spec, coding: true }).work;
  const tools = spec.role === 'builder' ? builderTools : reviewerTools;
  return [
    ...phaseContainerArguments(spec, options),
    'claude',
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    spec.model,
    spec.resume ? '--resume' : '--session-id',
    spec.sessionId,
    '--tools',
    tools.join(','),
    '--allowedTools',
    ...tools,
    '--strict-mcp-config',
    '--permission-prompts',
    'none',
    '--append-system-prompt',
    phasePrompts[spec.role].replaceAll('{{workspace}}', work),
  ];
}

const scanScript = `${readFileSync(new URL('../scan/workspace-scan.mjs', import.meta.url), 'utf8')}
process.stdout.write(JSON.stringify(scanWorkspace(JSON.parse(process.env.SCAN_OPTIONS))));
`;
// The shadow repository's path inside the scan's container.
const shadowMount = '/shadow';

// The scan's container: no network at all, the workspace read-only, and only the shadow
// repository writable. Git there reads config and attributes the agents wrote.
export function scanDockerArguments(request: ScanRequest, options: ContainerOptions) {
  const work = forkFolders(options, { ...request, coding: true }).work;
  const folders = factoryFolders(options, request.forkId);
  const scanOptions = {
    workspace: work,
    shadow: shadowMount,
    previous: request.previous,
    reviewed: request.reviewed,
    startSnapshot: request.startSnapshot,
  };
  return [
    'run',
    '--rm',
    '--name',
    scanContainerName(request.forkId),
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '2g',
    '--volume',
    `${work}:${work}:ro`,
    '--volume',
    `${folders.shadow}:${shadowMount}`,
    '--env',
    `SCAN_OPTIONS=${JSON.stringify(scanOptions)}`,
    options.image(),
    'node',
    '--input-type=module',
    '-e',
    scanScript,
  ];
}

// The model for small jobs, cheap and quick.
const completionModel: CompletionModel = 'haiku';

export const claudeCompletionArguments = (
  prompt: string,
  image: string,
  model: CompletionModel = completionModel,
) => [
  'run',
  '--rm',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  ...sandboxArguments(),
  image,
  'claude',
  '-p',
  prompt,
  '--model',
  model,
  '--tools',
  '',
  '--output-format',
  'json',
];

// A container attached to this process as one engine run: its stream-json events, its exit, and a
// stop that escalates to a kill.
// `inspect`: for a container kept after it stops, reads why it stopped and removes it, once its
// process has exited or failed to start, whether or not anything listens for the exit.
function attachRun(
  child: ChildProcessWithoutNullStreams,
  name: string,
  pass: EgressPass,
  cleanUp: () => void,
  containers: ContainerRuntime,
  inspect?: (process: {
    code: number | null;
    signal: string | null;
    stderr: string;
  }) => Promise<ContainerExit>,
): EngineRun {
  const eventListeners: ((event: EngineEvent) => void)[] = [];
  let errorOutput = '';
  createInterface({ input: child.stdout }).on('line', (line) => {
    for (const event of parseClaudeStreamLine(line)) {
      for (const listener of eventListeners) listener(event);
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    errorOutput = (errorOutput + chunk.toString()).slice(-4_000);
  });
  type ExitResult = { code: number | null; error?: string; exit?: ContainerExit };
  const exited = new Promise<ExitResult>((resolve) => {
    let settled = false;
    const finish = (code: number | null, signal: string | null, failure?: string) => {
      if (settled) return;
      settled = true;
      pass.close();
      cleanUp();
      const result: ExitResult = failure
        ? { code: null, error: failure }
        : code === 0
          ? { code }
          : { code, error: errorOutput.trim() || undefined };
      if (!inspect) return resolve(result);
      void inspect({ code, signal, stderr: errorOutput }).then(
        (exit) => resolve({ ...result, exit }),
        () => resolve(result),
      );
    };
    child.on('error', (error) => finish(null, null, error.message));
    child.on('exit', (code, signal) => finish(code, signal));
  });
  const run: EngineRun = {
    send: (text) => child.stdin.write(streamUserMessage(text)),
    onEvent: (listener) => eventListeners.push(listener),
    onExit: (listener) => void exited.then(listener),
    allowHosts: (hosts) => pass.allow(hosts),
    stop: (stopOptions) => {
      if (stopOptions?.immediately) {
        child.kill('SIGKILL');
        containers.kill(name);
        return;
      }
      child.stdin.end();
      setTimeout(() => {
        if (child.exitCode === null) run.stop({ immediately: true });
      }, killAfterMs).unref();
    },
  };
  return run;
}

export function claudeCodeEngine(options: ClaudeEngineOptions): Engine {
  const containers = options.runtime ?? runtime;
  // Shared by runs that start together, so they never both create the proxy.
  let egressCheck: Promise<void> | null = null;
  const sessionsOf = (forkId: string) =>
    forkFolders(options, { forkId, explorationId: '', coding: false }).sessions;
  return {
    sessions: {
      lastEntryId(forkId, sessionId, answer) {
        const file = sessionFile(sessionsOf(forkId), sessionId);
        return file && lastEntryId(file, answer);
      },
      copy: (fromForkId, toForkId, sessionId) =>
        copySessionFile(sessionsOf(fromForkId), sessionsOf(toForkId), sessionId),
    },
    async ready(spec) {
      egressCheck ??= keepEgressRunning({
        image: options.image(),
        port: options.port,
        toolsPort: options.toolsPort,
        egressPath: options.egressPath,
      }).finally(() => (egressCheck = null));
      await egressCheck;
      if (spec?.coding) {
        await options.ensureGitHubTokens?.(spec.credentials.map((credential) => credential.name));
      }
    },
    complete(prompt, completion) {
      return new Promise((resolve, reject) => {
        writeModelToken(options.egressPath, options.oauthToken());
        const pass = openEgressPass(
          options.egressPath,
          options.port,
          `completion-${randomBytes(6).toString('hex')}`,
          noHosts,
        );
        const child = containers.start(
          claudeCompletionArguments(prompt, options.image(), completion?.model),
          { ...process.env, ...pass.environment },
        );
        child.stdin.end();
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
        child.on('error', (error) => {
          pass.close();
          reject(error);
        });
        child.on('exit', () => {
          pass.close();
          try {
            const result = JSON.parse(output) as { result?: string; is_error?: boolean };
            if (result.is_error || !result.result) throw new Error(result.result ?? 'No answer.');
            resolve(result.result.trim());
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
    },
    start(spec) {
      const folders = forkFolders(options, spec);
      mkdirSync(folders.work, { recursive: true });
      mkdirSync(folders.sessions, { recursive: true });
      if (spec.coding) {
        writeCredentialFiles(folders.credentials, spec.credentials, options.githubToken);
      }
      writeModelToken(options.egressPath, options.oauthToken());
      const pass = openEgressPass(options.egressPath, options.port, spec.forkId, spec.network);
      const child = containers.start(claudeDockerArguments(spec, options), {
        ...process.env,
        ...pass.environment,
      });
      return attachRun(
        child,
        containerName(spec.forkId),
        pass,
        () => removeCredentialFiles(folders.credentials),
        containers,
      );
    },
    async startPhase(spec) {
      const name = phaseContainerName(spec.forkId);
      // A container of the same name, left by a runner that stopped, would keep this one from
      // starting.
      await removeContainer(containers, name);
      const folders = factoryFolders(options, spec.forkId);
      const work = forkFolders(options, { ...spec, coding: true }).work;
      mkdirSync(work, { recursive: true });
      mkdirSync(spec.role === 'builder' ? folders.builderSessions : folders.reviewerSessions, {
        recursive: true,
      });
      if (spec.role === 'builder' && spec.signing) {
        writeCredentialFiles(folders.credentials, [spec.signing]);
      }
      if (spec.role === 'reviewer') {
        rmSync(folders.reviewerTmp, { recursive: true, force: true });
        for (const [path, text] of Object.entries(spec.tmpFiles)) {
          const file = join(folders.reviewerTmp, path);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
        mkdirSync(folders.reviewerTmp, { recursive: true });
      }
      writeModelToken(options.egressPath, options.oauthToken());
      const pass = openEgressPass(
        options.egressPath,
        options.port,
        `phase-${spec.forkId}`,
        spec.network,
        { tools: false },
      );
      const child = containers.start(phaseDockerArguments(spec, options), {
        ...process.env,
        ...pass.environment,
      });
      return attachRun(
        child,
        name,
        pass,
        () => removeCredentialFiles(folders.credentials),
        containers,
        (process) => inspectAndRemove(containers, name, process, options.codingLimits.memory),
      );
    },
    async scanWorkspace(request) {
      mkdirSync(factoryFolders(options, request.forkId).shadow, { recursive: true });
      const result = await containers.command(scanDockerArguments(request, options), {
        timeoutMs: 10 * 60_000,
      });
      if (result.code !== 0) {
        throw new Error(`The workspace scan failed: ${result.output.trim().slice(-2_000)}`);
      }
      const scan = checkedScan(JSON.parse(result.output.slice(result.output.indexOf('{'))));
      // The heads decide what the gate lets through, so they come from the host, not the scan.
      const work = forkFolders(options, { ...request, coding: true }).work;
      for (const repo of scan.repos) {
        if (headFromFiles(join(work, repo.path)) !== repo.head) {
          throw new Error(
            `The workspace scan reported another head for ${repo.path} than its files.`,
          );
        }
      }
      return scan;
    },
  };
}
