import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { join } from 'node:path';

// Claude Code's own session files: `<projects>/<folder named after a working directory>/<id>.jsonl`.
// `--resume <id>` finds a session in any folder there, but only in real folders and files, never
// through a symlink, so a session another fork gets is a copy.

const sessionFileName = (sessionId: string) => `${sessionId}.jsonl`;

const realDirectory = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// The real file of a session in a fork's projects folder, or null when it has none.
export function sessionFile(projectsPath: string, sessionId: string) {
  let folders: string[];
  try {
    folders = readdirSync(projectsPath);
  } catch {
    return null;
  }
  for (const folder of folders) {
    if (!realDirectory(join(projectsPath, folder))) continue;
    const path = join(projectsPath, folder, sessionFileName(sessionId));
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  return null;
}

interface SessionLine {
  type?: string;
  uuid?: string;
  isSidechain?: boolean;
}

// Only the tail is read at first: a long session grows to tens of MB, and this runs at every turn's
// end for every fork.
const tailBytes = 256 * 1024;

// The uuid of the session's newest answer entry: read after a turn, it is where the turn ended, and
// `--resume-session-at` accepts it. The stream doesn't give it: an answer of several blocks streams
// ids derived from it, which the cut refuses. User entries after it belong to the next turn, as a
// message sent meanwhile; bookkeeping lines have no place in the conversation, and a subagent's
// entries (sidechain) are not part of it.
export function lastEntryId(path: string) {
  const file = openSync(path, 'r');
  try {
    const size = fstatSync(file).size;
    for (let length = tailBytes; ; length *= 4) {
      const start = Math.max(0, size - length);
      const buffer = Buffer.alloc(size - start);
      readSync(file, buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8').split('\n');
      // A line cut by the start of the tail is read whole with a wider one.
      if (start > 0) lines.shift();
      const found = newestAnswerEntry(lines);
      if (found || start === 0) return found;
    }
  } finally {
    closeSync(file);
  }
}

function newestAnswerEntry(lines: string[]) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!.trim();
    if (!line) continue;
    let entry: SessionLine;
    try {
      entry = JSON.parse(line) as SessionLine;
    } catch {
      // A line still being written when the file was read.
      continue;
    }
    if (entry.type === 'assistant' && entry.uuid && entry.isSidechain !== true) return entry.uuid;
  }
  return null;
}

// Copies a session into another fork's projects folder under the same id, into a folder of the same
// name. A session the target already has is left as it is: the copy was made before.
export function copySessionFile(
  fromProjectsPath: string,
  toProjectsPath: string,
  sessionId: string,
) {
  if (sessionFile(toProjectsPath, sessionId)) return;
  const source = sessionFile(fromProjectsPath, sessionId);
  if (!source) throw new Error(`The session ${sessionId} is not in the source fork's folder.`);
  // The target folder is the fork's own `~/.claude/projects`, which its agent can write: a link
  // there must not take the copy anywhere else, so only real folders are used, and the file is
  // created new, never written through an existing one.
  if (lstatSync(toProjectsPath, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(toProjectsPath, { recursive: true });
  }
  if (!realDirectory(toProjectsPath)) {
    throw new Error("The fork's sessions folder is not a real folder.");
  }
  const folder = join(toProjectsPath, source.split('/').at(-2)!);
  if (lstatSync(folder, { throwIfNoEntry: false }) === undefined) mkdirSync(folder);
  if (!realDirectory(folder)) throw new Error(`${folder} is not a real folder.`);
  copyFileSync(source, join(folder, sessionFileName(sessionId)), constants.COPYFILE_EXCL);
}
