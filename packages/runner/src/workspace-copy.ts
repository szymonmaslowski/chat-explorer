import { constants } from 'node:fs';
import { cp, lstat, mkdir, readdir } from 'node:fs/promises';
import type { DiskGuard } from './disk-guard.js';

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

// Copies a coding fork's workspace into another fork's, as for the new half of a split. The agent
// writes the workspace and can plant links to anywhere on the host, so a link is copied as the link
// itself, never followed. Files are cloned where the disk can, so a large copy takes little room
// until either side changes it. A workspace that was never made copies as an empty one.
export async function copyWorkspace(
  from: string,
  to: string,
  guard?: Pick<DiskGuard, 'copyRefusal'>,
) {
  const existing = await readdir(to).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  if (existing.length > 0) throw new Error("The new fork's workspace isn't empty.");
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
  await cp(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
  });
}
