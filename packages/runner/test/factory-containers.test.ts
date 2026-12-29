import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeDockerArguments,
  factoryFolders,
  phaseDockerArguments,
  scanDockerArguments,
} from '../src/claude-engine.js';
import type { Credential } from '../src/access-config.js';
import { noHosts, type PhaseRunSpec } from '../src/engine.js';
import { checkedScan, headFromFiles, ScanOutputError } from '../src/factory/checked-scan.js';
import { checkedAccess, phaseNetwork, RunRefusedError } from '../src/run-spec.js';
import { defaultCodingLimits, type RunnerConfig } from '../src/runner-config.js';

const options = {
  image: () => 'chat-explorer-claude:2.1.319',
  port: 4517,
  forksPath: '/home/me/.chat-explorer/runner/forks',
  workspacesPath: '/home/me/.chat-explorer/workspaces',
  filesPath: '/home/me/.chat-explorer/files',
  egressPath: '/home/me/.chat-explorer/runner/egress',
  codingLimits: { memory: '6g', processes: 1024, cpus: 6 },
};
const workspace = '/home/me/.chat-explorer/workspaces/chat000001/fork000001';
const folders = factoryFolders(options, 'fork000001');

const signing: Credential = {
  name: 'Commit signing',
  type: 'signing',
  file: '/home/me/.ssh/signing',
  username: 'x-access-token',
  hosts: [],
  knownHosts: [],
  hidden: false,
};

const phase = (role: PhaseRunSpec['role'], extra: Partial<PhaseRunSpec> = {}): PhaseRunSpec => ({
  forkId: 'fork000001',
  explorationId: 'chat000001',
  role,
  model: 'opus',
  sessionId: 'session-1',
  resume: false,
  network: noHosts,
  signing: null,
  tmpFiles: {},
  ...extra,
});

const volumes = (args: string[]) =>
  args.flatMap((argument, index) => (args[index - 1] === '--volume' ? [argument] : []));

describe("a factory phase's container", () => {
  it("gives the Builder the workspace writable, its own sessions, and the fork's signing key", () => {
    const args = phaseDockerArguments(phase('builder', { signing }), options);

    expect(volumes(args)).toEqual([
      `${folders.credentials}:/credentials:ro`,
      `${workspace}:${workspace}`,
      `${folders.builderSessions}:/home/agent/.claude/projects`,
    ]);
  });

  it('gives the Reviewer the workspace read-only, a /tmp of its own and no credential', () => {
    const args = phaseDockerArguments(phase('reviewer', { signing }), options);

    expect(volumes(args)).toEqual([
      `${workspace}:${workspace}:ro`,
      `${folders.reviewerTmp}:/tmp`,
      `${folders.reviewerSessions}:/home/agent/.claude/projects`,
    ]);
    expect(args.join(' ')).not.toContain('GIT_CONFIG_SYSTEM');
  });

  it.each(['builder', 'reviewer'] as const)(
    'runs the %s hardened, with no tools server and no tools token',
    (role) => {
      const args = phaseDockerArguments(phase(role), options);

      expect(args).toEqual(
        expect.arrayContaining(['--cap-drop', 'ALL', '--network', 'chat-explorer-sandbox']),
      );
      expect(args).toContain('--strict-mcp-config');
      expect(args).not.toContain('--mcp-config');
      expect(args.join(' ')).not.toMatch(/Bearer|api\/tools/);
    },
  );

  it("keeps a phase's container once it stops, under its name, while a scan's goes by itself", () => {
    const scan = scanDockerArguments(
      {
        forkId: 'fork000001',
        explorationId: 'chat000001',
        previous: null,
        reviewed: null,
        startSnapshot: null,
      },
      options,
    );

    for (const role of ['builder', 'reviewer'] as const) {
      const args = phaseDockerArguments(phase(role), options);
      expect(args).not.toContain('--rm');
      expect(args).toEqual(expect.arrayContaining(['--name', 'chat-explorer-phase-fork000001']));
    }
    expect(scan).toContain('--rm');
  });

  it('lets the Reviewer read and run commands, but not edit files', () => {
    const tools = (role: PhaseRunSpec['role']) => {
      const args = phaseDockerArguments(phase(role), options);
      return args[args.indexOf('--tools') + 1]!.split(',');
    };

    expect(tools('builder')).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write']));
    expect(tools('reviewer')).toEqual(expect.arrayContaining(['Bash', 'Read']));
    expect(tools('reviewer')).not.toEqual(expect.arrayContaining(['Edit']));
    expect(tools('reviewer')).not.toEqual(expect.arrayContaining(['Write']));
  });
});

describe("a workspace scan's container", () => {
  it('has no network, reads the workspace read-only and writes only the shadow repository', () => {
    const args = scanDockerArguments(
      {
        forkId: 'fork000001',
        explorationId: 'chat000001',
        previous: null,
        reviewed: null,
        startSnapshot: null,
      },
      options,
    );

    expect(args).toEqual(expect.arrayContaining(['--network', 'none', '--cap-drop', 'ALL']));
    expect(volumes(args)).toEqual([`${workspace}:${workspace}:ro`, `${folders.shadow}:/shadow`]);
  });
});

describe('the review credential', () => {
  it('is never in a container spec, not even for a fork that names it', () => {
    const reviewKey = '/home/me/.chat-explorer/runner/secrets/review-app.pem';
    const config: RunnerConfig = {
      path: '/runner/config.json',
      coding: { enabled: true, ...defaultCodingLimits, allowedHosts: null, credentials: [signing] },
      localBackend: true,
      autonomousForksPerHour: 5,
      reviewApp: { appId: '1', installationId: '2', file: reviewKey },
    };
    const pick = (credentials: string[]) =>
      checkedAccess({ hosts: [], registries: [], credentials }, config);
    const fork = {
      forkId: 'fork000001',
      explorationId: 'chat000001',
      model: 'sonnet' as const,
      sessionId: 'session-1',
      resume: false,
      cutAtEntryId: null,
      coding: true,
      workspaceReadOnly: false,
      systemPrompt: '',
      toolsUrl: 'http://host.docker.internal:4518/api/tools/mcp',
      toolsToken: 'job-token',
      ...pick(['Commit signing']),
    };
    const specs = [
      claudeDockerArguments(fork, options),
      phaseDockerArguments(phase('builder', { signing }), options),
      phaseDockerArguments(phase('reviewer'), options),
      scanDockerArguments(
        { ...fork, previous: null, reviewed: null, startSnapshot: null },
        options,
      ),
    ];

    expect(() => pick(['reviewApp'])).toThrow(RunRefusedError);
    for (const args of specs) expect(args.join(' ')).not.toContain(reviewKey);
    expect(fork.credentials.map((credential) => credential.file)).not.toContain(reviewKey);
  });
});

describe("a factory phase's network", () => {
  const config = (allowedHosts: RunnerConfig['coding']['allowedHosts']): RunnerConfig => ({
    path: '/runner/config.json',
    coding: {
      enabled: true,
      ...defaultCodingLimits,
      allowedHosts,
      credentials: [
        {
          ...signing,
          name: 'Builder app',
          type: 'github-app',
          hosts: [{ pattern: 'api.github.com:443', private: false, hidden: false }],
        },
      ],
    },
    localBackend: true,
    autonomousForksPerHour: 5,
    reviewApp: null,
  });

  it("reaches the package registries the runner's ceiling allows, and never the git host", () => {
    const open = phaseNetwork(config(null));
    const ceiling = phaseNetwork(
      config([{ pattern: 'registry.npmjs.org:443', private: false, hidden: false }]),
    );

    expect(open.hosts).toContain('registry.npmjs.org:443');
    expect(open.hosts).not.toEqual(expect.arrayContaining(['github.com:443']));
    expect(open.hosts).not.toEqual(expect.arrayContaining(['api.github.com:443']));
    expect(ceiling.hosts).toEqual(['registry.npmjs.org:443']);
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a scan's output", () => {
  const output = (path: string) => ({
    snapshot: 'a'.repeat(40),
    repos: [
      {
        path,
        head: 'b'.repeat(40),
        base: null,
        diffFrom: null,
        roundFrom: null,
        branch: 'main',
        clean: true,
        uncommitted: null,
        remotes: [],
        changes: [],
        moreChanges: 0,
      },
    ],
    removed: [],
    outside: { changes: [], moreChanges: 0, diff: '' },
  });

  it.each(['../elsewhere', '/etc', 'app/../../x'])('is refused with a repository at %s', (path) => {
    expect(() => checkedScan(output(path))).toThrow(ScanOutputError);
  });

  it('is refused with a head that is not a commit hash', () => {
    expect(() => checkedScan({ ...output('app'), snapshot: 'main' })).toThrow(ScanOutputError);
  });

  it('carries a valid scan', () => {
    expect(checkedScan(output('app')).repos.map((repo) => repo.path)).toEqual(['app']);
  });
});

describe("a repository's head read from its files", () => {
  const repository = () => {
    const root = mkdtempSync(join(tmpdir(), 'head-'));
    roots.push(root);
    mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
    return root;
  };

  it('follows the branch HEAD names, loose or packed', () => {
    const loose = repository();
    writeFileSync(join(loose, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(loose, '.git', 'refs', 'heads', 'main'), `${'c'.repeat(40)}\n`);
    const packed = repository();
    writeFileSync(join(packed, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(
      join(packed, '.git', 'packed-refs'),
      `# pack-refs\n${'d'.repeat(40)} refs/heads/main\n`,
    );

    expect(headFromFiles(loose)).toBe('c'.repeat(40));
    expect(headFromFiles(packed)).toBe('d'.repeat(40));
  });

  it('reads nothing outside the git folder', () => {
    const root = repository();
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/../../outside\n');
    writeFileSync(join(root, 'outside'), `${'e'.repeat(40)}\n`);

    expect(headFromFiles(root)).toBeNull();
  });
});
