import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyWorkspace } from '../src/workspace-copy.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A fork's workspace with a file, and the folders around it on the host.
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-copy-'));
  roots.push(root);
  const from = join(root, 'fork_a');
  const to = join(root, 'fork_b');
  const outside = join(root, 'outside');
  mkdirSync(join(from, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(from, 'src', 'main.ts'), 'export {};');
  writeFileSync(join(outside, 'secret.txt'), 'host only');
  return { from, to, outside };
}

describe("copying a coding fork's workspace", () => {
  it('copies its files', async () => {
    const { from, to } = setup();

    await copyWorkspace(from, to);

    expect(readFileSync(join(to, 'src', 'main.ts'), 'utf8')).toBe('export {};');
  });

  it('copies a link the agent planted as the link itself, never what it points at', async () => {
    const { from, to, outside } = setup();
    symlinkSync(outside, join(from, 'host-folder'));
    symlinkSync(join('..', 'outside', 'secret.txt'), join(from, 'host-file'));

    await copyWorkspace(from, to);

    for (const link of ['host-folder', 'host-file']) {
      expect(lstatSync(join(to, link)).isSymbolicLink()).toBe(true);
    }
    expect([readlinkSync(join(to, 'host-folder')), readlinkSync(join(to, 'host-file'))]).toEqual([
      outside,
      join('..', 'outside', 'secret.txt'),
    ]);
  });

  it("refuses a new fork's workspace that isn't empty", async () => {
    const { from, to } = setup();
    mkdirSync(to);
    writeFileSync(join(to, 'kept.txt'), 'already here');

    await expect(copyWorkspace(from, to)).rejects.toThrow("The new fork's workspace isn't empty");

    expect(readdirSync(to)).toEqual(['kept.txt']);
  });

  it('refuses a copy the disk guard turns down, before copying anything', async () => {
    const { from, to } = setup();
    const guard = { copyRefusal: async () => 'Too little free space.' };

    await expect(copyWorkspace(from, to, guard)).rejects.toThrow('Too little free space.');

    expect(() => readdirSync(to)).toThrow();
  });

  it('leaves the new fork no files when the copy fails partway', async () => {
    const { from, to } = setup();
    writeFileSync(join(from, 'a-file.txt'), 'copied first');
    // A named pipe is a file the copy refuses.
    execFileSync('mkfifo', [join(from, 'src', 'pipe')]);

    await expect(copyWorkspace(from, to)).rejects.toThrow();

    expect(readdirSync(join(to, '..')).sort()).toEqual(['fork_a', 'outside']);
  });

  it("copies into the new fork's folder when it is there already, empty", async () => {
    const { from, to } = setup();
    mkdirSync(to);

    await copyWorkspace(from, to);

    expect(readFileSync(join(to, 'src', 'main.ts'), 'utf8')).toBe('export {};');
  });

  it('makes an empty workspace when the fork never had one', async () => {
    const { to } = setup();

    await copyWorkspace(join(to, '..', 'fork_never'), to);

    expect(readdirSync(to)).toEqual([]);
  });
});
