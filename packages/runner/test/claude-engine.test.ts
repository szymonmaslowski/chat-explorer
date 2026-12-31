import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCompletionArguments, claudeDockerArguments } from '../src/claude-engine.js';
import { claudeDockerfile, isolatedDockerConfig, newerVersion } from '../src/claude-image.js';
import { toolSummary } from '@chat-explorer/shared/tool-summary.js';
import { parseClaudeStreamLine, streamUserMessage } from '../src/claude-stream.js';
import { egressFolders, openEgressPass } from '../src/egress.js';
import { noHosts } from '../src/engine.js';

const recorded = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n');

describe('reading Claude Code stream-json', () => {
  it('turns a recorded two-turn run into session, activity, usage and answers', () => {
    const events = recorded.flatMap(parseClaudeStreamLine);
    expect(events[0]).toEqual({
      type: 'session',
      sessionId: '11111111-2222-3333-4444-555555555555',
      model: 'claude-haiku-5-5',
    });
    expect(events.filter((event) => event.type === 'tool')).toEqual([
      expect.objectContaining({ name: 'WebSearch', summary: expect.stringMatching(/^Searching/) }),
      expect.objectContaining({ name: 'WebSearch' }),
    ]);
    const finished = events.filter((event) => event.type === 'turn-finished');
    expect(finished).toHaveLength(2);
    expect(finished[0]).toMatchObject({ failed: false, contextWindow: 1_000_000 });
    expect(finished[1]).toMatchObject({ answer: 'SECOND OK' });
    const usage = events.filter((event) => event.type === 'usage');
    expect(usage.length).toBeGreaterThan(0);
    expect(usage[0]).toEqual({
      type: 'usage',
      model: 'claude-haiku-5-5',
      contextTokens: 2 + 2820 + 1397,
      cacheLifetimeMs: 60 * 60_000,
    });
    expect(events.some((event) => event.type === 'rate-limited')).toBe(false);
  });

  it('reports the lifetime of the cache entries a request wrote, and none for a cache read', () => {
    const usageLine = (usage: object) =>
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { model: 'claude-sonnet-5-5', content: [], usage },
      });
    const lifetime = (usage: object) =>
      parseClaudeStreamLine(usageLine(usage)).find((event) => event.type === 'usage');
    expect(
      lifetime({ cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 } }),
    ).toMatchObject({ cacheLifetimeMs: 5 * 60_000 });
    expect(lifetime({ cache_read_input_tokens: 500 })).toMatchObject({ cacheLifetimeMs: null });
  });

  it('runs a completion on the cheap model, or on the one it asks for', () => {
    const modelOf = (args: string[]) => args[args.indexOf('--model') + 1];
    expect(modelOf(claudeCompletionArguments('Name it', 'image'))).toBe('haiku');
    expect(modelOf(claudeCompletionArguments('Write it', 'image', 'sonnet'))).toBe('sonnet');
  });

  it('reports a usage limit that is reached', () => {
    const line = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: 1_794_199_800 },
    });
    expect(parseClaudeStreamLine(line)).toEqual([
      { type: 'rate-limited', resetsAt: 1_794_199_800 },
    ]);
  });

  it('ignores lines that are not JSON', () => {
    expect(parseClaudeStreamLine('not json')).toEqual([]);
  });

  it('describes tool calls in plain words', () => {
    expect(toolSummary('Read', { file_path: '/files/abc/report.pdf' })).toBe('Reading report.pdf');
    expect(toolSummary('mcp__chat__add_notes', {})).toBe('Using add notes');
    expect(toolSummary('Bash', { command: 'npm test' })).toBe('Running npm test');
  });

  it("reads a tool call's result, as text, and whether it failed, leaving out a subagent's", () => {
    const result = (parent: string | null, content: unknown, isError = false) =>
      JSON.stringify({
        type: 'user',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', content, is_error: isError }] },
      });

    const events = [
      result(null, 'line one\nline two'),
      result(null, [{ type: 'text', text: 'Not found' }], true),
      result('toolu_1', 'inside a subagent'),
    ].flatMap(parseClaudeStreamLine);

    expect(events).toEqual([
      { type: 'tool-result', text: 'line one\nline two', failed: false },
      { type: 'tool-result', text: 'Not found', failed: true },
    ]);
  });

  it('gives a tool call and its result the same id, so a result goes under its step', () => {
    const call = JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        model: 'opus',
        content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'ls' } }],
      },
    });
    const result = JSON.stringify({
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'a.ts' }] },
    });

    expect([call, result].flatMap(parseClaudeStreamLine)).toEqual([
      { type: 'tool', name: 'Bash', summary: 'Running ls', id: 'toolu_9' },
      { type: 'tool-result', text: 'a.ts', failed: false, toolUseId: 'toolu_9' },
    ]);
  });

  it('writes a user message as one line of JSON', () => {
    expect(JSON.parse(streamUserMessage('Hi'))).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Hi' },
    });
  });

  it('reads the heartbeat of a running tool call, so a long build is not taken for stuck', () => {
    const line = JSON.stringify({
      type: 'tool_progress',
      tool_name: 'Bash',
      elapsed_time_seconds: 30,
      heartbeat: true,
    });
    expect(parseClaudeStreamLine(line)).toEqual([{ type: 'heartbeat' }]);
  });
});

describe('starting Claude Code in Docker', () => {
  const spec = {
    forkId: 'fork000001',
    explorationId: 'chat000001',
    model: 'sonnet' as const,
    sessionId: 'session-1',
    resume: true,
    coding: false,
    workspaceReadOnly: false,
    network: noHosts,
    credentials: [],
    systemPrompt: 'Be brief.',
    toolsUrl: 'http://host.docker.internal:4518/api/tools/mcp',
    toolsToken: 'job-token',
  };
  const options = {
    image: () => 'chat-explorer-claude:2.1.319',
    port: 4517,
    forksPath: '/home/me/.chat-explorer/runner/forks',
    workspacesPath: '/home/me/.chat-explorer/workspaces',
    filesPath: '/home/me/.chat-explorer/files',
    egressPath: '/home/me/.chat-explorer/runner/egress',
    codingLimits: { memory: '6g', processes: 1024, cpus: 6 },
  };
  const args = claudeDockerArguments(spec, options);

  it('reaches the outside only through the egress proxy, its sign-in kept out of the arguments', () => {
    expect(args).toEqual(expect.arrayContaining(['--network', 'chat-explorer-sandbox']));
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
      expect(args).toEqual(expect.arrayContaining(['--env', name]));
    }
    expect(args.join(' ')).not.toContain('chat-explorer-egress');
  });

  it('runs hardened, with the token from the environment and nothing else of the host', () => {
    expect(args).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--rm', '--interactive']));
    expect(args).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(args.join(' ')).not.toContain('sk-ant');
    expect(args).toContain('/home/me/.chat-explorer/files:/home/me/.chat-explorer/files:ro');
    expect(args).toContain(
      '/home/me/.chat-explorer/runner/forks/fork000001/work:/home/me/.chat-explorer/runner/forks/fork000001/work',
    );
  });

  it('resumes the session, takes stream input and reaches only the job tools', () => {
    expect(args).toEqual(expect.arrayContaining(['--resume', 'session-1', '--strict-mcp-config']));
    expect(args).toEqual(expect.arrayContaining(['--input-format', 'stream-json']));
    const mcpConfig = JSON.parse(args[args.indexOf('--mcp-config') + 1]!);
    expect(mcpConfig.mcpServers.chat).toEqual({
      type: 'http',
      url: spec.toolsUrl,
      headers: { Authorization: 'Bearer job-token' },
    });
  });

  it('gives a chat fork only web search and reading its uploads', () => {
    expect(args[args.indexOf('--tools') + 1]).toBe('WebSearch,Read');
    expect(args).not.toContain('Bash');
  });

  it('gives a coding fork its workspace, shell and file tools, and its own sessions folder', () => {
    const coding = claudeDockerArguments(
      { ...spec, forkId: 'fork_0000000002', explorationId: 'chat_0000000002', coding: true },
      options,
    );
    const workspace = '/home/me/.chat-explorer/workspaces/chat_0000000002/fork_0000000002';
    expect(coding).toEqual(
      expect.arrayContaining([
        '--volume',
        `${workspace}:${workspace}`,
        '--workdir',
        workspace,
        '--volume',
        '/home/me/.chat-explorer/runner/forks/fork_0000000002/claude-projects:/home/agent/.claude/projects',
        '--memory',
        '6g',
        '--pids-limit',
        '1024',
        '--cpus',
        '6',
      ]),
    );
    expect(coding[coding.indexOf('--tools') + 1]).toBe(
      'Bash,Read,Edit,Write,Glob,Grep,WebSearch,TodoWrite',
    );
    expect(coding.at(-1)).toContain(`Your workspace is ${workspace}`);
    expect(coding.at(-1)).toContain('Never end a turn with uncommitted changes');
    expect(coding.at(-1)).toContain('read its AGENTS.md and CLAUDE.md');
    expect(args.at(-1)).not.toContain('AGENTS.md');
    expect(coding).toEqual(expect.arrayContaining(['--env', 'NODE_USE_ENV_PROXY=1']));
    expect(coding).toEqual(expect.arrayContaining(['--env', 'CHAT_EXPLORER_DOCKER_TESTS=0']));
    expect(args).not.toContain('CHAT_EXPLORER_DOCKER_TESTS=0');
    expect(args).not.toContain('NODE_USE_ENV_PROXY=1');
    expect(coding.join(' ')).not.toContain('/home/me/.chat-explorer/runner/config.json');
  });

  it("mounts a coding fork's workspace read-only while a factory run holds it", () => {
    const workspace = '/home/me/.chat-explorer/workspaces/chat000001/fork000001';
    const mounts = (workspaceReadOnly: boolean) =>
      claudeDockerArguments({ ...spec, coding: true, workspaceReadOnly }, options).filter(
        (argument) => argument.startsWith(`${workspace}:`),
      );

    expect(mounts(true)).toEqual([`${workspace}:${workspace}:ro`]);
    expect(mounts(false)).toEqual([`${workspace}:${workspace}`]);
  });

  it('tells a fork with a signing key to commit as the user and credit itself in a trailer', () => {
    const signing = {
      name: 'Commit signing',
      type: 'signing' as const,
      file: '/home/me/.chat-explorer/runner/secrets/signing-key',
      username: 'x-access-token',
      hosts: [],
      knownHosts: [],
      hidden: false,
    };
    const prompt = claudeDockerArguments(
      { ...spec, forkId: 'fork_0000000003', coding: true, credentials: [signing] },
      options,
    ).at(-1);
    expect(prompt).toContain('with the user as author and committer');
    expect(prompt).toContain(
      'end each message with the trailer "Co-Authored-By: Claude (fork_0000000003) <noreply@anthropic.com>"',
    );
    expect(prompt).toContain('Never set an author or committer (--author');
    expect(prompt).not.toContain('Commit with --author');
    expect(prompt).toContain('never pass --no-gpg-sign');
  });

  it('tells a coding fork without a signing key to ask for it, not to invent an identity', () => {
    for (const credentials of [
      [],
      [
        {
          name: 'App',
          type: 'github-app' as const,
          file: '/app.pem',
          username: 'x-access-token',
          hosts: [],
          knownHosts: [],
          hidden: false,
        },
      ],
    ]) {
      const prompt = claudeDockerArguments({ ...spec, coding: true, credentials }, options).at(-1);
      expect(prompt).toContain('This fork has no signing key');
      expect(prompt).toContain('ask the user to tick "Commit signing"');
      expect(prompt).toContain("Don't set user.name, user.email or a committer yourself");
    }
    const signing = {
      name: 'Commit signing',
      type: 'signing' as const,
      file: '/key',
      username: 'x-access-token',
      hosts: [],
      knownHosts: [],
      hidden: false,
    };
    const signed = claudeDockerArguments(
      { ...spec, coding: true, credentials: [signing] },
      options,
    ).at(-1);
    expect(signed).not.toContain('This fork has no signing key');
  });

  it('leaves the CPUs uncapped unless capped, and offers coding processes first to the OOM killer', () => {
    const uncapped = claudeDockerArguments(
      { ...spec, coding: true },
      { ...options, codingLimits: { memory: '6g', processes: 1024 } },
    );
    expect(uncapped).not.toContain('--cpus');
    expect(uncapped).toEqual(expect.arrayContaining(['--oom-score-adj', '500']));
    expect(claudeDockerArguments(spec, options)).not.toContain('--oom-score-adj');
    expect(claudeDockerArguments(spec, options)).toEqual(expect.arrayContaining(['--cpus', '2']));
  });

  it('builds an image at the given Claude Code version with the updater off', () => {
    const dockerfile = claudeDockerfile('2.1.319');
    expect(dockerfile).toMatch(/^FROM node:22-slim@sha256:/);
    expect(dockerfile).toContain('@anthropic-ai/claude-code@2.1.319');
    expect(dockerfile).toContain('DISABLE_AUTOUPDATER=1');
    expect(dockerfile).toMatch(/apt-get install .*\bgit\b.*\bopenssh-client\b/);
    expect(dockerfile.indexOf('apt-get install')).toBeLessThan(dockerfile.indexOf('claude-code@'));
    expect(dockerfile).toContain('chat-explorer.image-recipe="4"');
  });

  it("has gh, which reads the GitHub App's token the runner keeps fresh", () => {
    const dockerfile = claudeDockerfile('2.1.319');
    expect(dockerfile).toMatch(/apt-get install .*\bgh\b/);
    expect(dockerfile).toContain('> /usr/local/bin/gh');
    expect(dockerfile).toContain('GH_TOKEN=$(cat /credentials/github-token)');
    expect(dockerfile).toContain('exec /usr/bin/gh "$@"');
  });

  it('has pnpm and a browser for end-to-end tests, before Claude Code so a new version reuses the layers', () => {
    const dockerfile = claudeDockerfile('2.1.319');
    expect(dockerfile).toMatch(/apt-get install .*\bchromium\b/);
    expect(dockerfile).toContain('npm install -g pnpm@10.4.1');
    expect(dockerfile).toContain('CHAT_EXPLORER_CHROME=/usr/bin/chromium');
    expect(dockerfile.indexOf('pnpm@')).toBeLessThan(dockerfile.indexOf('claude-code@'));
  });
});

describe('picking the newest Claude Code image', () => {
  it('compares versions by number, not as text', () => {
    expect(newerVersion('2.1.9', '2.1.10')).toBe('2.1.10');
    expect(newerVersion('2.1.321', '2.1.319')).toBe('2.1.321');
    expect(['2.1.317', '2.1.321', '2.1.319'].reduce(newerVersion)).toBe('2.1.321');
  });
});

describe('building the Claude Code image', () => {
  it('uses a Docker config with no credential helper, keeping the CLI plugins', async () => {
    const directory = await isolatedDockerConfig();
    const config = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'));
    expect(config).not.toHaveProperty('credsStore');
    expect(config).not.toHaveProperty('credHelpers');
    expect(config.cliPluginsExtraDirs).toEqual([join(homedir(), '.docker', 'cli-plugins')]);
    rmSync(directory, { recursive: true });
  });
});

describe("a container's pass through the egress proxy", () => {
  it('signs in as its fork, follows a changed list, and ends with the container', () => {
    const egressPath = mkdtempSync(join(tmpdir(), 'egress-pass-'));
    const pass = openEgressPass(egressPath, 4517, 'fork_0000000001', {
      ...noHosts,
      hosts: ['github.com:443'],
    });
    const file = join(egressFolders(egressPath).policies, 'fork_0000000001.json');
    const policy = () =>
      JSON.parse(readFileSync(file, 'utf8')) as { token: string; hosts: string[] };
    const { token } = policy();
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(policy().hosts).toEqual(['github.com:443']);
    expect(pass.environment.HTTPS_PROXY).toBe(
      `http://fork_0000000001:${token}@chat-explorer-egress-4517:3128`,
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(pass.environment.NO_PROXY).toBe('chat-explorer-egress-4517,localhost,127.0.0.1,::1');
    expect(pass.environment.CLAUDE_CODE_OAUTH_TOKEN).toBe(`sk-ant-oat01-fork_0000000001.${token}`);
    expect(pass.environment.ANTHROPIC_BASE_URL).toBe('http://chat-explorer-egress-4517:3129');
    const changed = {
      hosts: ['github.com:443', 'git.home.example.com:2222'],
      privateHosts: ['git.home.example.com:2222'],
      hiddenHosts: ['git.home.example.com:2222'],
    };
    pass.allow(changed);
    expect(policy()).toEqual({ token, ...changed });
    expect(readdirSync(egressFolders(egressPath).policies)).toEqual(['fork_0000000001.json']);
    pass.close();
    expect(existsSync(file)).toBe(false);
    rmSync(egressPath, { recursive: true });
  });
});
