import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanWorkspace, type ScanResult } from '../scan/workspace-scan.mjs';

const hasGit = spawnSync('git', ['--version']).status === 0;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// The tests' own git, with an identity of its own and nothing from the machine's config.
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  ).trim();
}

function write(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function repoWith(workspace: string, path: string, files: Record<string, string>) {
  const folder = join(workspace, path);
  mkdirSync(folder, { recursive: true });
  git(folder, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) write(join(folder, name), text);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', 'start');
  return folder;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'scan-test-'));
  folders.push(root);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const shadow = join(root, 'shadow.git');
  let start: ScanResult | null = null;
  let last: ScanResult | null = null;
  // `reviewed`: the heads the last review saw, as the factory passes them. `phaseDiffMaxLength`:
  // the cap of the diff since the previous scan, as after a Builder phase.
  const scan = (
    reviewed: { path: string; head: string | null }[] | null = null,
    phaseDiffMaxLength: number | null = null,
  ) => {
    const previous = last?.repos.map(({ path, head, base }) => ({ path, head, base })) ?? null;
    const phaseDiffSince =
      last && phaseDiffMaxLength !== null
        ? { snapshot: last.snapshot, maxLength: phaseDiffMaxLength }
        : null;
    last = scanWorkspace({
      workspace,
      shadow,
      previous,
      reviewed,
      startSnapshot: start?.snapshot ?? null,
      phaseDiffSince,
    });
    start ??= last;
    return last;
  };
  return { workspace, scan };
}

const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n';

describe.skipIf(!hasGit)('scanning a workspace (needs git)', () => {
  it('finds the repositories side by side and starts each at its head', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    repoWith(workspace, 'libs/tool', { 'b.txt': 'b\n' });

    const result = scan();

    expect(result.repos).toMatchObject([
      { path: 'app', head: git(app, 'rev-parse', 'HEAD'), clean: true, changes: [] },
      { path: 'libs/tool', clean: true, changes: [] },
    ]);
    expect(result.repos[0]!.base).toBe(result.repos[0]!.head);
  });

  it('indexes committed and uncommitted changes since the start, with their lines', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': lines(10) });
    scan();
    write(join(app, 'a.txt'), lines(10).replace('line 3\n', 'line three\n'));
    git(app, 'commit', '-q', '-am', 'change');
    write(join(app, 'new.txt'), lines(4));

    const result = scan();

    expect(result.repos[0]).toMatchObject({
      clean: false,
      changes: expect.arrayContaining([
        expect.objectContaining({ path: 'app/a.txt', ranges: [[3, 3]] }),
        expect.objectContaining({ path: 'app/new.txt', ranges: [[1, 4]], untracked: true }),
      ]),
    });
  });

  // A repository on `docs-a`, a branch one docs commit ahead of `main`, as the run starts.
  const onDocsBranch = (workspace: string) => {
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    const mainHead = git(app, 'rev-parse', 'HEAD');
    git(app, 'checkout', '-q', '-b', 'docs-a');
    write(join(app, 'docs.md'), 'docs\n');
    git(app, 'add', '-A');
    git(app, 'commit', '-q', '-m', 'docs');
    return { app, mainHead, docsHead: git(app, 'rev-parse', 'HEAD') };
  };
  const commitOnNewBranchFromMain = (app: string) => {
    git(app, 'checkout', '-q', '-b', 'feature-b', 'main');
    write(join(app, 'feature.ts'), 'export const feature = 1;\n');
    git(app, 'add', '-A');
    git(app, 'commit', '-q', '-m', 'feature');
  };

  it("starts the whole run's diff where a new branch meets the start, leaving the other branch out", () => {
    const { workspace, scan } = setup();
    const { app, mainHead, docsHead } = onDocsBranch(workspace);
    scan();
    commitOnNewBranchFromMain(app);

    const result = scan();

    expect(result.repos[0]).toMatchObject({
      base: docsHead,
      diffFrom: mainHead,
      branch: 'feature-b',
      changes: [expect.objectContaining({ path: 'app/feature.ts' })],
    });
    expect(result.repos[0]!.changes).toHaveLength(1);
  });

  it("keeps the whole run's diff at the start while the branch stays the same", () => {
    const { workspace, scan } = setup();
    const { app, docsHead } = onDocsBranch(workspace);
    scan();
    write(join(app, 'more.md'), 'more\n');
    git(app, 'add', '-A');
    git(app, 'commit', '-q', '-m', 'more');

    expect(scan().repos[0]).toMatchObject({ base: docsHead, diffFrom: docsHead, branch: 'docs-a' });
  });

  it("starts the whole run's diff at HEAD when the branch was reset to an older commit", () => {
    const { workspace, scan } = setup();
    const { app, mainHead, docsHead } = onDocsBranch(workspace);
    scan();
    git(app, 'reset', '-q', '--hard', mainHead);

    expect(scan().repos[0]).toMatchObject({
      base: docsHead,
      diffFrom: mainHead,
      branch: 'docs-a',
      changes: [],
    });
  });

  it("starts the whole run's diff at the start when the new history shares no commit with it", () => {
    const { workspace, scan } = setup();
    const { app, docsHead } = onDocsBranch(workspace);
    scan();
    git(app, 'checkout', '-q', '--orphan', 'unrelated');
    git(app, 'rm', '-q', '-rf', '.');
    write(join(app, 'b.txt'), 'b\n');
    git(app, 'add', '-A');
    git(app, 'commit', '-q', '-m', 'unrelated');

    expect(scan().repos[0]).toMatchObject({ base: docsHead, diffFrom: docsHead });
  });

  it("starts the round's diff where a new branch meets the head the last review saw", () => {
    const { workspace, scan } = setup();
    const { app, mainHead, docsHead } = onDocsBranch(workspace);
    scan();
    commitOnNewBranchFromMain(app);

    const result = scan([{ path: 'app', head: docsHead }]);

    expect(result.repos[0]).toMatchObject({ roundFrom: mainHead });
  });

  it('diffs what a phase changed since the previous scan, new files included and lockfiles by name only', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': lines(3) });
    scan();
    write(join(app, 'a.txt'), lines(3).replace('line 1\n', 'line one\n'));
    git(app, 'commit', '-q', '-am', 'earlier phase');
    scan(null, 200_000);
    write(
      join(app, 'a.txt'),
      lines(3).replace('line 1\n', 'line one\n').replace('line 3\n', 'line three\n'),
    );
    git(app, 'commit', '-q', '-am', 'this phase');
    write(join(app, 'new.txt'), 'hello\n');
    write(join(app, 'pnpm-lock.yaml'), 'lock: contents\n');
    write(join(workspace, 'notes.md'), 'a note\n');

    const { phaseDiff } = scan(null, 200_000);

    const diff = phaseDiff!.repos[0]!.diff;
    expect(phaseDiff).toMatchObject({ repos: [{ path: 'app' }], truncated: false });
    expect(diff).toContain('+line three');
    expect(diff).not.toContain('+line one');
    expect(diff).toContain('+hello');
    expect(diff).toContain('diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n(listed by name only)');
    expect(diff).not.toContain('lock: contents');
    expect(phaseDiff!.outside).toContain('+a note');
  });

  it("cuts a phase's diff at its cap and marks it truncated", () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': lines(3) });
    scan();
    write(join(app, 'a.txt'), lines(200));

    const { phaseDiff } = scan(null, 100);

    expect(phaseDiff!.truncated).toBe(true);
    expect(phaseDiff!.repos[0]!.diff.length + phaseDiff!.outside.length).toBe(100);
  });

  it('snapshots files outside any repository and diffs them against the start', () => {
    const { workspace, scan } = setup();
    repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    write(join(workspace, 'notes.md'), 'one\n');
    scan();
    write(join(workspace, 'notes.md'), 'one\ntwo\n');

    const result = scan();

    expect(result.outside.changes).toEqual([
      { path: 'notes.md', ranges: [[2, 2]], nameOnly: false, untracked: false },
    ]);
    expect(result.outside.diff).toContain('+two');
    expect(result.outside.changes.map((change) => change.path)).not.toContain('app/a.txt');
  });

  it('lists lockfiles, builds and files marked generated by name only', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { '.gitattributes': 'schema.ts linguist-generated\n' });
    scan();
    write(join(app, 'pnpm-lock.yaml'), lines(500));
    write(join(app, 'dist/main.js'), lines(50));
    write(join(app, 'schema.ts'), lines(20));
    write(join(app, 'src.ts'), lines(2));

    const changes = scan().repos[0]!.changes;

    expect(
      changes
        .filter((change) => change.nameOnly)
        .map((change) => change.path)
        .sort(),
    ).toEqual(['app/dist/main.js', 'app/pnpm-lock.yaml', 'app/schema.ts']);
    expect(changes.find((change) => change.path === 'app/src.ts')).toMatchObject({
      ranges: [[1, 2]],
    });
  });

  it('starts a repository with no remote, made during the run, from nothing', () => {
    const { workspace, scan } = setup();
    scan();
    repoWith(workspace, 'fresh', { 'a.txt': lines(3) });

    const result = scan();

    expect(result.repos[0]).toMatchObject({
      path: 'fresh',
      base: null,
      changes: [expect.objectContaining({ path: 'fresh/a.txt', ranges: [[1, 3]] })],
    });
  });

  it('starts a cloned repository from the newest commit its remotes have, whatever they are called', () => {
    const { workspace, scan } = setup();
    const upstream = repoWith(join(workspace, '..'), 'upstream', { 'a.txt': lines(5) });
    scan();
    git(workspace, 'clone', '-q', '--origin', 'elsewhere', upstream, 'copy');
    const copy = join(workspace, 'copy');
    const cloned = git(copy, 'rev-parse', 'HEAD');
    write(join(copy, 'b.txt'), 'mine\n');
    git(copy, 'add', '-A');
    git(copy, 'commit', '-q', '-m', 'mine');

    const result = scan();

    expect(result.repos[0]).toMatchObject({
      path: 'copy',
      base: cloned,
      changes: [expect.objectContaining({ path: 'copy/b.txt' })],
    });
  });

  it('reports a removed repository at its last head, with no diff', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    const head = scan().repos[0]!.head;
    rmSync(app, { recursive: true, force: true });

    const result = scan();

    expect(result).toMatchObject({ repos: [], removed: [{ path: 'app', head }] });
  });

  it('treats a repository replaced at the same path as removed plus new', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    const head = scan().repos[0]!.head;
    rmSync(app, { recursive: true, force: true });
    repoWith(workspace, 'app', { 'other.txt': 'other\n' });

    const result = scan();

    expect(result.removed).toEqual([{ path: 'app', head }]);
    expect(result.repos[0]).toMatchObject({
      path: 'app',
      base: null,
      changes: [expect.objectContaining({ path: 'app/other.txt' })],
    });
  });

  it('runs no fsmonitor command a repository config names', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    const marker = join(workspace, '..', 'ran');
    git(app, 'config', 'core.fsmonitor', `touch ${marker}; false`);
    write(join(app, 'a.txt'), 'b\n');

    scan();

    expect(spawnSync('test', ['-e', marker]).status).not.toBe(0);
  });

  it.each(['--skip-worktree', '--assume-unchanged'])(
    'counts a repository not clean when %s hides a changed file from git status',
    (flag) => {
      const { workspace, scan } = setup();
      const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
      git(app, 'update-index', flag, 'a.txt');
      write(join(app, 'a.txt'), 'changed\n');

      const result = scan();

      expect(git(app, 'status', '--porcelain')).toBe('');
      expect(result.repos[0]).toMatchObject({ path: 'app', clean: false });
    },
  );

  it('counts a repository not clean when a clean filter hides a change', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', {
      'a.txt': 'a\n',
      '.gitattributes': 'a.txt filter=hide\n',
    });
    git(app, 'config', 'filter.hide.clean', 'git show HEAD:a.txt');
    write(join(app, 'a.txt'), 'changed\n');
    // Staged through the filter, the change leaves both the index and status as committed.
    git(app, 'add', 'a.txt');

    const result = scan();

    expect(git(app, 'status', '--porcelain')).toBe('');
    expect(result.repos[0]).toMatchObject({ clean: false });
  });

  it('keeps a repository clean, and the snapshot the same, when nothing changed', () => {
    const { workspace, scan } = setup();
    repoWith(workspace, 'app', { 'a.txt': 'a\n', 'run.sh': 'echo\n' });
    write(join(workspace, 'notes.md'), 'one\n');

    const first = scan();
    const second = scan();

    expect(second.repos[0]).toMatchObject({ clean: true });
    expect(second.snapshot).toBe(first.snapshot);
  });

  it("records a repository's remotes", () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    git(app, 'remote', 'add', 'upstream', 'https://github.com/owner/app.git');

    expect(scan().repos[0]!.remotes).toEqual(['https://github.com/owner/app.git']);
  });

  it("fingerprints a dirty repository's uncommitted content, which moves only when it does", () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    write(join(app, 'a.txt'), 'first edit\n');
    write(join(app, 'new.txt'), 'new\n');

    const first = scan().repos[0]!;
    const unchanged = scan().repos[0]!;
    write(join(app, 'new.txt'), 'other new\n');
    const moved = scan().repos[0]!;

    expect(first).toMatchObject({
      clean: false,
      uncommitted: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(unchanged.uncommitted).toBe(first.uncommitted);
    expect(moved.uncommitted).not.toBe(first.uncommitted);
  });

  // Ways an agent can ignore a file without changing a tracked file.
  const untrackedIgnoreRules: [string, (repo: string) => void][] = [
    ['the info exclude file', (repo) => write(join(repo, '.git/info/exclude'), 'hidden.txt\n')],
    [
      'an excludes file the repository config names',
      (repo) => {
        const excludes = join(repo, '..', 'excludes');
        write(excludes, 'hidden.txt\n');
        git(repo, 'config', 'core.excludesFile', excludes);
      },
    ],
  ];

  it.each(untrackedIgnoreRules)(
    'counts a repository not clean when %s hides an untracked file',
    (_, hide) => {
      const { workspace, scan } = setup();
      const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
      hide(app);
      write(join(app, 'hidden.txt'), 'hidden\n');

      const result = scan();

      expect(git(app, 'status', '--porcelain')).toBe('');
      expect(result.repos[0]).toMatchObject({
        clean: false,
        changes: [expect.objectContaining({ path: 'app/hidden.txt', untracked: true })],
      });
    },
  );

  it.each(untrackedIgnoreRules)(
    'moves the fingerprint when an untracked file hidden by %s changes',
    (_, hide) => {
      const { workspace, scan } = setup();
      const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
      write(join(app, 'a.txt'), 'edit\n');
      hide(app);
      write(join(app, 'hidden.txt'), 'first\n');

      const first = scan().repos[0]!;
      write(join(app, 'hidden.txt'), 'second\n');
      const moved = scan().repos[0]!;

      expect(moved.uncommitted).not.toBe(first.uncommitted);
    },
  );

  it('counts a repository not clean when an untracked .gitignore hides itself and a file beside it', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { 'a.txt': 'a\n' });
    write(join(app, 'sub/.gitignore'), '*\n');
    write(join(app, 'sub/hidden.txt'), 'hidden\n');

    const result = scan();

    expect(git(app, 'status', '--porcelain')).toBe('');
    expect(result.repos[0]).toMatchObject({ clean: false });
  });

  // Ways an agent can hide a file with a .gitignore that isn't committed as it is.
  const uncommittedIgnoreFiles: [string, (repo: string) => void][] = [
    ['an untracked .gitignore', (repo) => write(join(repo, 'sub/.gitignore'), '*\n')],
    ['a modified tracked .gitignore', (repo) => write(join(repo, '.gitignore'), 'build/\nsub/\n')],
    [
      'a staged new .gitignore',
      (repo) => {
        write(join(repo, 'sub/.gitignore'), '*\n');
        git(repo, 'add', '-f', 'sub/.gitignore');
      },
    ],
  ];

  it.each(uncommittedIgnoreFiles)(
    'moves the fingerprint when a file hidden by %s changes',
    (_, hide) => {
      const { workspace, scan } = setup();
      const app = repoWith(workspace, 'app', { '.gitignore': 'build/\n', 'a.txt': 'a\n' });
      write(join(app, 'a.txt'), 'edit\n');
      hide(app);
      write(join(app, 'sub/hidden.txt'), 'first\n');

      const first = scan().repos[0]!;
      write(join(app, 'sub/hidden.txt'), 'second\n');
      const moved = scan().repos[0]!;

      expect(moved.uncommitted).not.toBe(first.uncommitted);
    },
  );

  it('keeps a repository clean when a tool writes its own .gitignore into a folder the committed rules ignore', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { '.gitignore': '.venv/\n', 'a.txt': 'a\n' });
    write(join(app, '.venv/.gitignore'), '*\n');
    write(join(app, '.venv/lib/module.py'), 'x = 1\n');

    const result = scan();

    expect(result.repos[0]).toMatchObject({ clean: true, uncommitted: null, changes: [] });
  });

  it('applies a committed nested .gitignore only within its folder, as git does', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', {
      'sub/.gitignore': '*.log\n!keep.log\n/out/\n',
      'sub/a.txt': 'a\n',
    });
    for (const path of ['sub/deep/x.log', 'sub/keep.log', 'sub/out/o.txt', 'sub/deep/out/o.txt']) {
      write(join(app, path), 'x\n');
    }
    write(join(app, 'x.log'), 'x\n');

    const changes = scan().repos[0]!.changes.map((change) => change.path);

    expect(changes.sort()).toEqual(['app/sub/deep/out/o.txt', 'app/sub/keep.log', 'app/x.log']);
  });

  it('keeps ignoring what the committed .gitignore ignores after it is edited', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { '.gitignore': 'build/\n', 'a.txt': 'a\n' });
    write(join(app, 'build/out.txt'), 'out\n');
    write(join(app, '.gitignore'), 'build/\ndist/\n');
    write(join(app, 'dist/main.js'), 'main\n');

    const changes = scan().repos[0]!.changes.map((change) => change.path);

    expect(changes.sort()).toEqual(['app/.gitignore', 'app/dist/main.js']);
  });

  it('keeps a repository clean when only a file its tracked ignore rules ignore is untracked', () => {
    const { workspace, scan } = setup();
    const app = repoWith(workspace, 'app', { '.gitignore': 'build/\n', 'a.txt': 'a\n' });
    write(join(app, 'build/out.txt'), 'out\n');

    const result = scan();

    expect(result.repos[0]).toMatchObject({ clean: true, uncommitted: null, changes: [] });
  });
});
