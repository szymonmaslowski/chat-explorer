import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
// An answer entry: one block of the answer `answerId`, as the engine writes each block.
const answerLine = (uuid: string, answerId = 'msg_answer', fields: object = {}) =>
  line({ type: 'assistant', uuid, message: { id: answerId }, ...fields });
const answer = { id: 'msg_answer', parts: 1 };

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

  it("reads the newest answer entry, skipping bookkeeping, a subagent's entries and a line still being written", () => {
    const path = writeSession(
      projects(),
      '-work',
      line({ type: 'user', uuid: 'question' }) +
        answerLine('answer') +
        answerLine('subagent', 'msg_subagent', { isSidechain: true }) +
        line({ type: 'system', uuid: 'turn-duration' }) +
        line({ type: 'last-prompt', lastPrompt: 'hi' }) +
        line({ type: 'api-request', id: 'request', uuid: 'not-an-entry' }) +
        '{"type":"assistant","uu',
    );
    expect(lastEntryId(path, answer)).toBe('answer');
  });

  it('ends the turn before a message sent meanwhile, which the engine wrote already', () => {
    const path = writeSession(
      projects(),
      '-work',
      line({ type: 'user', uuid: 'question' }) +
        answerLine('answer') +
        line({ type: 'user', uuid: 'sent-meanwhile' }) +
        line({ type: 'attachment', uuid: 'its-context' }),
    );
    expect(lastEntryId(path, answer)).toBe('answer');
  });

  it('finds the answer before a tail longer than it reads at first', () => {
    const bookkeeping = line({ type: 'progress', data: 'x'.repeat(1000) }).repeat(600);
    const path = writeSession(projects(), '-work', answerLine('answer') + bookkeeping);
    expect(lastEntryId(path, answer)).toBe('answer');
  });

  it("reads no entry while the file doesn't show the turn's last answer yet", () => {
    const path = writeSession(
      projects(),
      '-work',
      answerLine('earlier-turn', 'msg_earlier') + line({ type: 'user', uuid: 'question' }),
    );
    expect(lastEntryId(path, answer)).toBeNull();
  });

  it("reads no entry while the file holds only some of the answer's blocks", () => {
    const path = writeSession(
      projects(),
      '-work',
      answerLine('earlier-turn', 'msg_earlier') +
        line({ type: 'user', uuid: 'question' }) +
        answerLine('thinking') +
        answerLine('text'),
    );
    expect(lastEntryId(path, { id: 'msg_answer', parts: 3 })).toBeNull();
    expect(lastEntryId(path, { id: 'msg_answer', parts: 2 })).toBe('text');
  });

  it('reads further back for an answer whose blocks start before the tail', () => {
    const longBlock = 'x'.repeat(300 * 1024);
    const path = writeSession(
      projects(),
      '-work',
      answerLine('thinking', 'msg_answer', { text: longBlock }) + answerLine('text'),
    );
    expect(lastEntryId(path, { id: 'msg_answer', parts: 2 })).toBe('text');
  });

  it('has no entry to read in a session without one', () => {
    const path = writeSession(projects(), '-work', line({ type: 'user', uuid: 'question' }));
    expect(lastEntryId(path, answer)).toBeNull();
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
    writeSession(source, '-work', answerLine('newer'));
    const kept = writeSession(target, '-work', answerLine('own'));
    copySessionFile(source, target, sessionId);
    expect(lastEntryId(kept, answer)).toBe('own');
  });

  it("copies into a fork's folder that doesn't exist yet", () => {
    const source = projects();
    writeSession(source, '-work', line({ type: 'user', uuid: 'question' }));
    const target = join(projects(), 'new-fork', 'claude-projects');
    copySessionFile(source, target, sessionId);
    expect(sessionFile(target, sessionId)).not.toBeNull();
  });

  it("never writes through a link in the target fork's folder", () => {
    const source = projects();
    writeSession(source, '-work', line({ type: 'user', uuid: 'question' }));
    const outside = projects();
    const linkedFolder = projects();
    symlinkSync(outside, join(linkedFolder, '-work'));
    expect(() => copySessionFile(source, linkedFolder, sessionId)).toThrow('is not a real folder');
    const linkedFile = projects();
    mkdirSync(join(linkedFile, '-work'));
    symlinkSync(join(outside, 'target.jsonl'), join(linkedFile, '-work', `${sessionId}.jsonl`));
    expect(() => copySessionFile(source, linkedFile, sessionId)).toThrow();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses to copy a session the source fork does not have', () => {
    expect(() => copySessionFile(projects(), projects(), sessionId)).toThrow(
      "is not in the source fork's folder",
    );
  });
});
