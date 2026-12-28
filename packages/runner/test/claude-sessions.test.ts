import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copySessionFile, lastEntryId, sessionFile } from '../src/claude-sessions.js';

const sessionId = '11111111-2222-4333-8444-555555555555';
const line = (fields: object) => JSON.stringify(fields) + '\n';

function projects() {
  return realpathSync(mkdtempSync(join(tmpdir(), 'chat-explorer-projects-')));
}

function writeSession(projectsPath: string, folder: string, content: string) {
  mkdirSync(join(projectsPath, folder), { recursive: true });
  const path = join(projectsPath, folder, `${sessionId}.jsonl`);
  writeFileSync(path, content);
  return path;
}

describe("a fork's session files", () => {
  it('finds a session in any folder of the projects folder', () => {
    const projectsPath = projects();
    const path = writeSession(projectsPath, '-Users-me-work', line({ type: 'user', uuid: 'a' }));
    expect(sessionFile(projectsPath, sessionId)).toBe(path);
    expect(sessionFile(projectsPath, '99999999-2222-4333-8444-555555555555')).toBeNull();
    expect(sessionFile(join(projectsPath, 'missing'), sessionId)).toBeNull();
  });

  it('ignores a session behind a symlink, as the engine does', () => {
    const projectsPath = projects();
    const elsewhere = projects();
    writeSession(elsewhere, '-elsewhere', line({ type: 'user', uuid: 'a' }));
    symlinkSync(join(elsewhere, '-elsewhere'), join(projectsPath, '-linked'));
    mkdirSync(join(projectsPath, '-own'));
    symlinkSync(
      join(elsewhere, '-elsewhere', `${sessionId}.jsonl`),
      join(projectsPath, '-own', `${sessionId}.jsonl`),
    );
    expect(sessionFile(projectsPath, sessionId)).toBeNull();
  });

  it("reads the newest conversation entry, skipping bookkeeping, a subagent's entries and a line still being written", () => {
    const path = writeSession(
      projects(),
      '-work',
      line({ type: 'user', uuid: 'question' }) +
        line({ type: 'assistant', uuid: 'answer' }) +
        line({ type: 'assistant', uuid: 'subagent', isSidechain: true }) +
        line({ type: 'last-prompt', lastPrompt: 'hi' }) +
        line({ type: 'api-request', id: 'request', uuid: 'not-an-entry' }) +
        '{"type":"assistant","uu',
    );
    expect(lastEntryId(path)).toBe('answer');
  });

  it('has no entry to read in a session without one', () => {
    expect(lastEntryId(writeSession(projects(), '-work', line({ type: 'mode' })))).toBeNull();
  });

  it('copies a session to another fork as a file of its own, in a folder of the same name', () => {
    const source = projects();
    const target = projects();
    const content = line({ type: 'user', uuid: 'question' });
    writeSession(source, '-Users-me-work', content);
    copySessionFile(source, target, sessionId);
    const copied = join(target, '-Users-me-work', `${sessionId}.jsonl`);
    expect(sessionFile(target, sessionId)).toBe(copied);
    expect(readFileSync(copied, 'utf8')).toBe(content);
  });

  it('keeps the copy a fork already has', () => {
    const source = projects();
    const target = projects();
    writeSession(source, '-work', line({ type: 'user', uuid: 'newer' }));
    const kept = writeSession(target, '-work', line({ type: 'user', uuid: 'own' }));
    copySessionFile(source, target, sessionId);
    expect(lastEntryId(kept)).toBe('own');
  });

  it('refuses to copy a session the source fork does not have', () => {
    expect(() => copySessionFile(projects(), projects(), sessionId)).toThrow(
      "is not in the source fork's folder",
    );
  });
});
