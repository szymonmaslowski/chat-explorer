import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copySessionFile, lastEntryId, sessionFile } from './claude-sessions.js';
import { runtime } from './container-runtime.js';

export interface SessionOperationsCheck {
  available: boolean;
  // What failed, when they aren't available.
  reason: string | null;
}

const containerProjects = '/home/agent/.claude/projects';
const checkTimeoutMs = 2 * 60_000;

const answerId = (uuid: string) => `msg_check_${uuid}`;

const entry = (
  sessionId: string,
  uuid: string,
  parentUuid: string | null,
  role: 'user' | 'assistant',
  text: string,
) =>
  JSON.stringify({
    parentUuid,
    isSidechain: false,
    type: role,
    sessionId,
    uuid,
    cwd: '/home/agent',
    timestamp: new Date().toISOString(),
    message:
      role === 'user'
        ? { role, content: text }
        : {
            id: answerId(uuid),
            role,
            type: 'message',
            model: 'check',
            content: [{ type: 'text', text }],
          },
  }) + '\n';

// The session id of a run's first stream line, its `system/init`.
function startedSessionId(output: string) {
  for (const line of output.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; subtype?: string; session_id?: string };
      if (event.type === 'system' && event.subtype === 'init') return event.session_id ?? null;
    } catch {
      continue;
    }
  }
  return null;
}

// `claude -p` in the image, on a projects folder, with no network and no token. It finds and
// writes the session before it asks the model, so the run fails only after the part checked here.
async function runInImage(image: string, projectsPath: string, claudeArguments: string[]) {
  const prompt = JSON.stringify({ type: 'user', message: { role: 'user', content: 'check' } });
  const result = await runtime.command(
    [
      'run',
      '--rm',
      '--interactive',
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--volume',
      `${projectsPath}:${containerProjects}`,
      image,
      'claude',
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      ...claudeArguments,
    ],
    { stdin: prompt + '\n', timeoutMs: checkTimeoutMs },
  );
  return result.output;
}

// Whether the image's Claude Code does what forks' sessions rely on, on a made-up session: the
// turn's last entry is read from the file, the session copied to another fork's folder resumes
// there, and a run cuts it at that entry into a new session that resumes too. `--resume-session-at`
// is hidden from `--help`, so a version that drops it shows here before a split uses it.
export async function checkSessionOperations(image: string): Promise<SessionOperationsCheck> {
  // Docker Desktop shares /private, not the /var symlink in front of the temporary folder.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chat-explorer-sessions-')));
  try {
    const source = join(root, 'source');
    const target = join(root, 'target');
    const sessionId = randomUUID();
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
    mkdirSync(join(source, '-home-agent'), { recursive: true });
    mkdirSync(target);
    const file = join(source, '-home-agent', `${sessionId}.jsonl`);
    writeFileSync(file, entry(sessionId, ids[0], null, 'user', 'first question'));
    appendFileSync(file, entry(sessionId, ids[1], ids[0], 'assistant', 'first answer'));
    const recorded = lastEntryId(file, { id: answerId(ids[1]), parts: 1 });
    if (recorded !== ids[1]) return failed("The turn's last entry was not read from the file.");
    appendFileSync(file, entry(sessionId, ids[2], ids[1], 'user', 'second question'));
    appendFileSync(file, entry(sessionId, ids[3], ids[2], 'assistant', 'second answer'));

    copySessionFile(source, target, sessionId);
    const copied = await runInImage(image, target, ['--resume', sessionId]);
    if (startedSessionId(copied) !== sessionId) {
      return failed(`The copied session did not resume: ${lastLine(copied)}`);
    }

    const cutOutput = await runInImage(image, target, [
      '--resume',
      sessionId,
      '--fork-session',
      `--resume-session-at=${recorded}`,
    ]);
    const cutId = startedSessionId(cutOutput);
    if (!cutId || cutId === sessionId) {
      return failed(`The cut did not start a new session: ${lastLine(cutOutput)}`);
    }
    const cutFile = sessionFile(target, cutId);
    if (!cutFile) return failed('The cut session has no file.');
    const cut = readFileSync(cutFile, 'utf8');
    if (!cut.includes(ids[1]) || cut.includes(ids[2]) || cut.includes(ids[3])) {
      return failed('The cut session does not end at the entry it was cut at.');
    }
    const resumed = await runInImage(image, target, ['--resume', cutId]);
    if (startedSessionId(resumed) !== cutId) {
      return failed(`The cut session did not resume: ${lastLine(resumed)}`);
    }
    return { available: true, reason: null };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const failed = (reason: string): SessionOperationsCheck => ({ available: false, reason });

const lastLine = (output: string) => output.trim().split('\n').at(-1)?.slice(0, 300) ?? '';
