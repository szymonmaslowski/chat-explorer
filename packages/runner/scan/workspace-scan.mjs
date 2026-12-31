// What changed in a fork's workspace during a factory run. It runs in a container of its own, with
// no network and the workspace read-only: git reads each repository's own config and attributes,
// which the agents could have written, and a filter or hook planted there must run nowhere near
// the host. Only Node's built-ins, since the runner passes this file's source to `node -e`.
//
// An outer shadow repository, outside the workspace, snapshots every file that no repository in
// the workspace holds, and lists the repositories, which its status shows as untracked folders.
// Git can't track a nested repository's files from outside, so each one is read with its own git.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Git's empty tree, for a diff of everything when there is no commit to start from.
export const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Kept out of the snapshot of files outside any repository: installs and caches nobody reviews.
const shadowIgnores = [
  'node_modules/',
  '.pnpm-store/',
  '.cache/',
  '__pycache__/',
  '.venv/',
  'target/',
  '.DS_Store',
];

// Listed by name in the index, never by line: lockfiles, builds and minified files.
const generatedPatterns = [
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/,
  /(^|\/)dist\//,
  /\.min\.(js|css)$/,
  /\.map$/,
];

// The index stops listing a repository's files after this many, so a mass change stays readable.
const maxIndexedFiles = 200;

// Nothing a repository's config can name runs here: no fsmonitor, no hooks, no external diff or
// text conversion. Filters named in attributes still could, which is why this runs sandboxed.
const safeConfig = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.quotePath=false',
];

// The workspace's owner on the host isn't the container's user, and git refuses a repository it
// doesn't own unless the protected config says otherwise.
let globalConfig = null;
function gitEnvironment() {
  if (globalConfig === null) {
    globalConfig = join(mkdtempSync(join(tmpdir(), 'scan-')), 'gitconfig');
    writeFileSync(globalConfig, '[safe]\n\tdirectory = *\n');
  }
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

function git(args, options = {}) {
  const result = spawnSync('git', [...safeConfig, ...args], {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: gitEnvironment(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }
  return { ok: result.status === 0, output: result.stdout };
}

const splitZ = (output) => output.split('\0').filter(Boolean);

// A line of the .gitignore in `directory`, rewritten to mean the same from the repository's root.
function rootedIgnorePattern(directory, line) {
  if (directory === '' || line === '' || line.startsWith('#')) return line;
  const negated = line.startsWith('!');
  const pattern = negated ? line.slice(1) : line;
  // A pattern with a slash before its end is relative to its own folder; one without matches at
  // any depth below it.
  const anchored = pattern.slice(0, -1).includes('/');
  const folder = directory.replace(/[\\*?[ ]/g, '\\$&');
  const rooted = anchored ? `/${folder}/${pattern.replace(/^\//, '')}` : `/${folder}/**/${pattern}`;
  return negated ? `!${rooted}` : rooted;
}

// Only the .gitignore files committed at the head count, read from the head rather than the working
// tree: an agent can write the info exclude file, an excludes file named in config, or a .gitignore
// it doesn't commit, to hide untracked files from the clean check and the fingerprint.
function untrackedFiles(cwd, head) {
  const entries = head === null ? [] : splitZ(git(['ls-tree', '-r', '-z', head], { cwd }).output);
  const rules = [];
  for (const entry of entries) {
    const [meta, path] = [
      entry.slice(0, entry.indexOf('\t')),
      entry.slice(entry.indexOf('\t') + 1),
    ];
    const [mode, , hash] = meta.split(' ');
    // Git doesn't follow a .gitignore that is a symbolic link.
    if (mode === '120000' || (path !== '.gitignore' && !path.endsWith('/.gitignore'))) continue;
    const directory = path.slice(0, -'.gitignore'.length).replace(/\/$/, '');
    const text = git(['cat-file', 'blob', hash], { cwd }).output;
    // Git reads a parent's rules before its children's, and later rules win.
    rules.push({
      depth: path.split('/').length,
      lines: text.split('\n').map((line) => rootedIgnorePattern(directory, line)),
    });
  }
  gitEnvironment();
  const rulesFile = join(dirname(globalConfig), 'ignore-rules');
  const ordered = rules.sort((first, second) => first.depth - second.depth);
  writeFileSync(rulesFile, `${ordered.flatMap((rule) => rule.lines).join('\n')}\n`);
  const args = ['ls-files', '--others', `--exclude-from=${rulesFile}`, '-z'];
  return splitZ(git(['-c', 'core.excludesFile=', ...args], { cwd }).output);
}

// The new side's changed lines of a unified diff with no context, per file.
export function changedRanges(diff) {
  const files = new Map();
  let current = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const path = line.slice(4);
      current = path === '/dev/null' ? null : path.replace(/^b\//, '');
      if (current && !files.has(current)) files.set(current, []);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !current) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    // A hunk that only removes lines is shown where they were.
    const range =
      count === 0 ? [Math.max(start, 1), Math.max(start, 1)] : [start, start + count - 1];
    const ranges = files.get(current);
    const last = ranges.at(-1);
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else ranges.push(range);
  }
  return files;
}

// Bigger new files are listed by name only, like binaries.
const maxCountedBytes = 2 * 1024 * 1024;

// A new file's line count, or null for one that is binary or too big to count.
function lineCount(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return 0;
    if (stat.size > maxCountedBytes) return null;
    const head = Buffer.alloc(Math.min(stat.size, 8000));
    const descriptor = openSync(file, 'r');
    readSync(descriptor, head, 0, head.length, 0);
    closeSync(descriptor);
    if (head.includes(0)) return null;
    const text = readFileSync(file, 'utf8');
    if (text.length === 0) return 0;
    return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch {
    return 0;
  }
}

// Files the repository's attributes mark as generated or not to diff, or the default list does.
function generatedFiles(cwd, paths) {
  const generated = new Set(paths.filter((path) => generatedPatterns.some((p) => p.test(path))));
  if (paths.length === 0) return generated;
  const result = spawnSync(
    'git',
    [...safeConfig, 'check-attr', '-z', '--stdin', 'diff', 'linguist-generated'],
    { cwd, input: paths.join('\0'), encoding: 'utf8', env: gitEnvironment() },
  );
  const fields = splitZ(result.stdout ?? '');
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [path, attribute, value] = [fields[index], fields[index + 1], fields[index + 2]];
    if (attribute === 'diff' && value === 'unset') generated.add(path);
    if (attribute === 'linguist-generated' && (value === 'set' || value === 'true')) {
      generated.add(path);
    }
  }
  return generated;
}

// Every changed file of a repository since `from`, committed or not, untracked files included.
function repoChanges(cwd, from, prefix, untracked) {
  const base = from ?? emptyTree;
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
  const numstat = splitZ(git([...diffArgs, '--numstat', '-z', base], { cwd }).output);
  const binary = new Set();
  const changed = [];
  for (let index = 0; index < numstat.length; index += 1) {
    const [added, removed, path] = numstat[index].split('\t');
    // A rename comes as an empty path followed by its old and new names.
    const name = path === '' ? numstat[(index += 2)] : path;
    if (added === '-' && removed === '-') binary.add(name);
    changed.push(name);
  }
  const ranges = changedRanges(git([...diffArgs, '--unified=0', base], { cwd }).output);
  for (const path of untracked) {
    const lines = lineCount(join(cwd, path));
    if (lines === null) binary.add(path);
    ranges.set(path, lines ? [[1, lines]] : []);
    changed.push(path);
  }
  const generated = generatedFiles(cwd, changed);
  return changed.map((path) => ({
    path: prefix ? `${prefix}/${path}` : path,
    ranges: binary.has(path) || generated.has(path) ? [] : (ranges.get(path) ?? []),
    nameOnly: binary.has(path) || generated.has(path),
    untracked: untracked.includes(path),
  }));
}

const commitExists = (cwd, sha) =>
  sha !== null && git(['cat-file', '-e', `${sha}^{commit}`], { cwd, allowFailure: true }).ok;

// Where a repository first seen after the start begins: past every commit a remote has, whatever
// the remotes are called. With no remote-tracking ref at all, every commit is new.
function baseOfNewRepo(cwd, head) {
  if (head === null) return null;
  const remotes = splitZ(
    git(['for-each-ref', '--format=%(refname)%00', 'refs/remotes'], { cwd }).output,
  );
  if (remotes.length === 0) return null;
  const lines = git(['rev-list', '--boundary', head, '--not', '--remotes'], { cwd })
    .output.split('\n')
    .filter(Boolean);
  if (lines.length === 0) return head;
  const boundaries = lines.filter((line) => line.startsWith('-')).map((line) => line.slice(1));
  if (boundaries.length === 0) return null;
  if (boundaries.length === 1) return boundaries[0];
  const merged = git(['merge-base', '--octopus', ...boundaries], { cwd, allowFailure: true });
  return merged.ok ? merged.output.trim() : null;
}

// The newest commit both histories share, or null when they share none or one is missing. A diff
// from there leaves out what only the other line of history has, as after a switch of branch.
function mergeBase(cwd, first, second) {
  if (first === null || second === null) return null;
  const result = git(['merge-base', first, second], { cwd, allowFailure: true });
  return result.ok ? result.output.trim() : null;
}

// The checked-out branch's short name, or null on a detached HEAD.
function branchOf(cwd) {
  const result = git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd, allowFailure: true });
  return result.ok ? result.output.trim() : null;
}

function headOf(cwd) {
  const result = git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd, allowFailure: true });
  return result.ok ? result.output.trim() : null;
}

// Whether every file the head commit holds is in the working tree exactly as committed, content
// and mode. Git's own status trusts the index's flags (skip-worktree, assume-unchanged) and the
// clean filters the repository's config names, all of which an agent can set, so the files are
// hashed here the way git hashes a blob, with no filter.
function headMismatches(cwd, head) {
  if (head === null) return [];
  const format = git(['rev-parse', '--show-object-format'], { cwd, allowFailure: true });
  const algorithm = format.ok && format.output.trim() === 'sha256' ? 'sha256' : 'sha1';
  const blobHash = (content) =>
    createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
  const entries = splitZ(git(['ls-tree', '-r', '-z', '--full-tree', head], { cwd }).output);
  const mismatches = [];
  for (const entry of entries) {
    const [meta, path] = [
      entry.slice(0, entry.indexOf('\t')),
      entry.slice(entry.indexOf('\t') + 1),
    ];
    const [mode, type, hash] = meta.split(' ');
    // A submodule is its own repository, read on its own if the scan finds it.
    if (type === 'commit') continue;
    const file = join(cwd, path);
    let stat;
    try {
      stat = lstatSync(file);
    } catch {
      mismatches.push(`${path}\0missing`);
      continue;
    }
    // What the file is now, as git would hash it: a symlink by its target, a file by its content.
    const now = stat.isSymbolicLink()
      ? `120000 ${blobHash(Buffer.from(readlinkSync(file)))}`
      : stat.isFile()
        ? `${(stat.mode & 0o111) !== 0 ? '100755' : '100644'} ${blobHash(readFileSync(file))}`
        : 'other';
    if (now !== `${mode} ${hash}`) mismatches.push(`${path}\0${now}`);
  }
  return mismatches;
}

// A fingerprint of a repository's uncommitted state: what status lists of its tracked files, every
// file of its head that differs and how, and the content of every untracked file. Null for a clean
// repository. Two scans of a dirty repository then compare equal only if its uncommitted content
// didn't move.
function uncommittedDigest(cwd, trackedStatus, mismatches, untracked) {
  if (trackedStatus === '' && mismatches.length === 0 && untracked.length === 0) return null;
  const digest = createHash('sha256').update(trackedStatus).update('\0\0');
  for (const mismatch of mismatches) digest.update(mismatch).update('\0\0');
  for (const path of untracked.sort()) {
    let content;
    try {
      content = readFileSync(join(cwd, path));
    } catch {
      content = Buffer.from('unreadable');
    }
    digest.update(path).update('\0').update(createHash('sha256').update(content).digest('hex'));
  }
  return digest.digest('hex');
}

// The repository's remote URLs, read here, where nothing its config names can reach the host.
function remotesOf(cwd) {
  const result = git(
    ['config', '--local', '--no-includes', '--get-regexp', '^remote\\..*\\.url$'],
    { cwd, allowFailure: true },
  );
  return result.output
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(' ') + 1))
    .sort();
}

function shadowGit(options, args, allowFailure = false) {
  return git([`--git-dir=${options.shadow}`, `--work-tree=${options.workspace}`, ...args], {
    cwd: options.workspace,
    allowFailure,
  });
}

// The repositories in the workspace, by path: the workspace itself when it is one, and every
// folder the shadow repository sees as a repository of its own.
function findRepos(options) {
  if (existsSync(join(options.workspace, '.git'))) return ['.'];
  const status = splitZ(
    shadowGit(options, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).output,
  );
  return status
    .filter((entry) => entry.startsWith('?? ') && entry.endsWith('/'))
    .map((entry) => entry.slice(3, -1))
    .filter((path) => existsSync(join(options.workspace, path, '.git')))
    .sort();
}

function ensureShadow(options) {
  if (!existsSync(join(options.shadow, 'HEAD'))) {
    git(['init', '-q', '--bare', options.shadow]);
  }
  mkdirSync(join(options.shadow, 'info'), { recursive: true });
  writeFileSync(join(options.shadow, 'info', 'exclude'), `${shadowIgnores.join('\n')}\n`);
}

function snapshot(options, repos) {
  if (repos.includes('.')) {
    shadowGit(options, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '.']);
  } else {
    for (const path of repos) {
      shadowGit(options, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', path]);
    }
    const excluded = repos.map((path) => `:(exclude,literal)${path}`);
    shadowGit(options, ['add', '-A', '--', '.', ...excluded]);
  }
  // Unchanged files keep the snapshot they had, so two scans of the same files compare equal.
  const previous = shadowGit(options, ['rev-parse', '--verify', '-q', 'HEAD'], true);
  if (previous.ok && shadowGit(options, ['diff', '--cached', '--quiet', 'HEAD'], true).ok) {
    return previous.output.trim();
  }
  shadowGit(options, [
    '-c',
    'user.name=factory',
    '-c',
    'user.email=factory@localhost',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '--no-verify',
    '-m',
    'scan',
  ]);
  return shadowGit(options, ['rev-parse', 'HEAD']).output.trim();
}

// A unified diff's blocks, one per file, each with the path its header names.
function diffBlocks(diff) {
  return diff
    .split(/^(?=diff --git )/m)
    .filter(Boolean)
    .map((block) => ({
      path:
        /^\+\+\+ b\/(.*)$/m.exec(block)?.[1] ??
        /^--- a\/(.*)$/m.exec(block)?.[1] ??
        block.slice(0, block.indexOf('\n')),
      block,
    }));
}

// The blocks as one diff, with the files listed by name only cut to their header.
const joinBlocks = (blocks, nameOnly) =>
  blocks
    .map(({ path, block }) =>
      nameOnly.has(path)
        ? `${block.slice(0, block.indexOf('\n'))}\n(listed by name only)\n`
        : block,
    )
    .join('');

// What changed in a repository since `from`: its tracked files, uncommitted changes included, and
// its new files. A new file too big to count is listed by name only, as in the index.
function repoPhaseDiff(cwd, from, untracked) {
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
  const tracked = diffBlocks(git([...diffArgs, from ?? emptyTree], { cwd }).output);
  const tooBig = new Set();
  const added = untracked.map((path) => {
    if (lineCount(join(cwd, path)) === null) tooBig.add(path);
    const block = tooBig.has(path)
      ? `diff --git a/${path} b/${path}\nnew file\n`
      : git([...diffArgs, '--no-index', '--', '/dev/null', path], { cwd, allowFailure: true })
          .output;
    return { path, block };
  });
  const blocks = [...tracked, ...added];
  const nameOnly = generatedFiles(
    cwd,
    blocks.map((entry) => entry.path),
  );
  for (const path of tooBig) nameOnly.add(path);
  return joinBlocks(blocks, nameOnly);
}

// Cuts each diff in turn to what is left of `maxLength`, marking the result truncated once any is.
function cappedDiffs(diffs, maxLength) {
  let left = maxLength;
  let truncated = false;
  const capped = diffs.map((diff) => {
    if (diff.length <= left) {
      left -= diff.length;
      return diff;
    }
    truncated = true;
    const kept = diff.slice(0, left);
    left = 0;
    return kept;
  });
  return { capped, truncated };
}

// `previous`: the repositories the run's last scan recorded, or null for the start scan, where
// every repository starts at its head. `reviewed`: their heads the last review saw, or null before
// any. `startSnapshot`: the start scan's, which the files outside any repository are diffed against.
// `phaseDiffSince`: for the scan after a Builder phase, the previous scan's snapshot and the cap of
// the diff of what the phase changed, which starts at each repository's previous head.
export function scanWorkspace(options) {
  const { previous, reviewed, startSnapshot, phaseDiffSince = null } = options;
  ensureShadow(options);
  const repos = findRepos(options);
  const before = new Map((previous ?? []).map((repo) => [repo.path, repo]));
  const removed = [];
  const scanned = repos.map((path) => {
    const cwd = join(options.workspace, path);
    const head = headOf(cwd);
    const earlier = before.get(path);
    before.delete(path);
    // A repository put back at the same path, whose recorded history isn't there, is a new one.
    const replaced =
      earlier !== undefined && earlier.head !== null && !commitExists(cwd, earlier.head);
    if (replaced) removed.push({ path, head: earlier.head });
    const base =
      previous === null ? head : earlier && !replaced ? earlier.base : baseOfNewRepo(cwd, head);
    const trackedStatus = git(['status', '--porcelain=v1', '-z', '--untracked-files=no'], {
      cwd,
    }).output;
    const mismatches = headMismatches(cwd, head);
    const untracked = untrackedFiles(cwd, head);
    const uncommitted = uncommittedDigest(cwd, trackedStatus, mismatches, untracked);
    const diffFrom = mergeBase(cwd, base, head) ?? base;
    const reviewedHead = reviewed?.find((repo) => repo.path === path)?.head ?? null;
    const roundFrom =
      reviewedHead === null ? null : (mergeBase(cwd, reviewedHead, head) ?? reviewedHead);
    const changes = repoChanges(cwd, diffFrom, path === '.' ? '' : path, untracked);
    const phaseFrom = earlier && !replaced ? earlier.head : diffFrom;
    const phaseDiff = phaseDiffSince ? repoPhaseDiff(cwd, phaseFrom, untracked) : null;
    return {
      phaseDiff,
      path,
      head,
      base,
      diffFrom,
      roundFrom,
      branch: branchOf(cwd),
      clean: uncommitted === null,
      uncommitted,
      changes,
      remotes: remotesOf(cwd),
    };
  });
  for (const earlier of before.values()) removed.push({ path: earlier.path, head: earlier.head });
  const shadowHead = snapshot(options, repos);
  const outsideFrom = startSnapshot ?? shadowHead;
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];
  const outsideDiff = shadowGit(options, [...diffArgs, outsideFrom, shadowHead]).output;
  const outsideRanges = changedRanges(
    shadowGit(options, [...diffArgs, '--unified=0', outsideFrom, shadowHead]).output,
  );
  const outsideNames = splitZ(
    shadowGit(options, [...diffArgs, '--name-only', '-z', outsideFrom, shadowHead]).output,
  );
  const outsideGenerated = new Set(
    outsideNames.filter((p) => generatedPatterns.some((g) => g.test(p))),
  );
  let phaseDiff = null;
  if (phaseDiffSince) {
    const outsideBlocks = diffBlocks(
      shadowGit(options, [...diffArgs, phaseDiffSince.snapshot, shadowHead]).output,
    );
    const outsideNameOnly = new Set(
      outsideBlocks
        .map((entry) => entry.path)
        .filter((path) => generatedPatterns.some((pattern) => pattern.test(path))),
    );
    const { capped, truncated } = cappedDiffs(
      [...scanned.map((repo) => repo.phaseDiff), joinBlocks(outsideBlocks, outsideNameOnly)],
      phaseDiffSince.maxLength,
    );
    phaseDiff = {
      repos: scanned.map((repo, index) => ({ path: repo.path, diff: capped[index] })),
      outside: capped.at(-1),
      truncated,
    };
  }
  return {
    snapshot: shadowHead,
    phaseDiff,
    repos: scanned.map(({ phaseDiff: _phaseDiff, ...repo }) => ({
      ...repo,
      changes: repo.changes.slice(0, maxIndexedFiles),
      moreChanges: Math.max(repo.changes.length - maxIndexedFiles, 0),
    })),
    removed,
    outside: {
      changes: outsideNames.slice(0, maxIndexedFiles).map((path) => ({
        path,
        ranges: outsideGenerated.has(path) ? [] : (outsideRanges.get(path) ?? []),
        nameOnly: outsideGenerated.has(path),
        untracked: false,
      })),
      moreChanges: Math.max(outsideNames.length - maxIndexedFiles, 0),
      diff: outsideDiff,
    },
  };
}
