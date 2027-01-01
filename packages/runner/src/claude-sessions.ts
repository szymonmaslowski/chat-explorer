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
import type { TurnAnswer } from './engine.js';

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
  message?: { id?: string };
}

// Only the tail is read at first: a long session grows to tens of MB, and this runs at every turn's
// end for every fork.
const tailBytes = 256 * 1024;

// The uuid of the session's newest answer entry, if it is the end of `answer`, the turn's last
// answer as the stream showed it: read after a turn, it is where the turn ended, and
// `--resume-session-at` accepts it. The stream doesn't give the uuid: an answer of several blocks
// streams ids derived from it, which the cut refuses. User entries after it belong to the next
// turn, as a message sent meanwhile; bookkeeping lines have no place in the conversation, and a
// subagent's entries (sidechain) are not part of it.
//
// The file is written apart from the stream and reaches the runner through the container's mount,
// so it may not hold the turn's end yet: null then, rather than an earlier entry, as a cut there
// would drop the turn's answer without a word. Each block of an answer is an entry of its own, all
// with the answer's id, so the newest entry must have that id and be its last streamed block.
export function lastEntryId(path: string, answer: TurnAnswer) {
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
      const found = answerEnd(lines, answer);
      if (found !== 'read-more') return found;
      if (start === 0) return null;
    }
  } finally {
    closeSync(file);
  }
}

// The newest answer entry's uuid if it ends `answer`, null if it doesn't, or 'read-more' when the
// lines don't reach back far enough to tell.
function answerEnd(lines: string[], answer: TurnAnswer) {
  let newest: string | null = null;
  let parts = 0;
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
    if (entry.type !== 'assistant' || !entry.uuid || entry.isSidechain === true) continue;
    // Another answer: the newest one, or the one before with fewer of this answer's blocks after
    // it than the stream showed.
    if (entry.message?.id !== answer.id) return null;
    newest ??= entry.uuid;
    parts += 1;
    if (parts >= answer.parts) return newest;
  }
  return 'read-more';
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
