import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Claude Code's own session files: `<projects>/<folder named after a working directory>/<id>.jsonl`.
// `--resume <id>` finds a session in any folder there, but only in real folders and files, never
// through a symlink, so a session another fork gets is a copy.

const sessionFileName = (sessionId: string) => `${sessionId}.jsonl`;

// The real file of a session in a fork's projects folder, or null when it has none.
export function sessionFile(projectsPath: string, sessionId: string) {
  let folders: string[];
  try {
    folders = readdirSync(projectsPath);
  } catch {
    return null;
  }
  for (const folder of folders) {
    if (!lstatSync(join(projectsPath, folder), { throwIfNoEntry: false })?.isDirectory()) continue;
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

// The entries of the conversation chain: what `--resume-session-at` accepts. Other lines carry the
// session's bookkeeping, and a subagent's entries (sidechain) are not part of the conversation.
const chainTypes = new Set(['user', 'assistant', 'system', 'attachment']);

// The uuid of the newest conversation entry in a session file: read after a turn, it is the turn's
// last entry. The stream doesn't give it: an answer of several blocks streams ids derived from it,
// which the cut refuses.
export function lastEntryId(path: string) {
  const lines = readFileSync(path, 'utf8').split('\n');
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
    if (entry.uuid && entry.type && chainTypes.has(entry.type) && entry.isSidechain !== true) {
      return entry.uuid;
    }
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
  const folder = join(toProjectsPath, source.split('/').at(-2)!);
  mkdirSync(folder, { recursive: true });
  copyFileSync(source, join(folder, sessionFileName(sessionId)));
}
