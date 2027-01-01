import { constants } from 'node:fs';
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DiskGuard } from './disk-guard.js';

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

// Copies a coding fork's workspace into another fork's, as for the new half of a split. The agent
// writes the workspace and can plant links to anywhere on the host, so a link is copied as the link
// itself, never followed. Files are cloned where the disk can, so a large copy takes little room
// until either side changes it. A workspace that was never made copies as an empty one.
// The copy goes to a folder beside the target and is renamed into place once whole, so a copy that
// fails, or dies with the runner, leaves the target as it was.
export async function copyWorkspace(
  from: string,
  to: string,
  guard?: Pick<DiskGuard, 'copyRefusal'>,
) {
  const existing = await readdir(to).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  if (existing.length > 0) {
    throw new Error("The new fork's workspace isn't empty, so it was left as it is.");
  }
  const source = await lstat(from).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (source === null) {
    await mkdir(to, { recursive: true });
    return;
  }
  if (!source.isDirectory()) throw new Error('The workspace to copy is not a folder.');
  const refusal = await guard?.copyRefusal(from);
  if (refusal) throw new Error(refusal);
  const staging = `${to}.copying`;
  // Left by a copy that died with its runner.
  await rm(staging, { recursive: true, force: true });
  await mkdir(dirname(to), { recursive: true });
  try {
    await cp(from, staging, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
    });
    await rename(staging, to);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
