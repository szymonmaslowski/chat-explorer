import { describe, expect, it } from 'vitest';
import { transcriptEntryHeadLength } from '../src/factory.js';
import { keptToolResult, redactSecrets, toolResultText } from '../src/tool-result.js';

describe("a tool call's result as text", () => {
  it.each([
    ['text, as it came', 'Tests 12 passed', 'Tests 12 passed'],
    [
      'blocks, by the text of each',
      [
        { type: 'text', text: 'Line one' },
        { type: 'image', source: {} },
        { type: 'text', text: 'Line two' },
      ],
      'Line one\nLine two',
    ],
    [
      "a command's output and errors",
      { stdout: 'built', stderr: 'a warning', interrupted: false },
      'built\na warning',
    ],
    [
      "a read file's content",
      { type: 'text', file: { filePath: 'a.ts', content: 'export {}' } },
      'export {}',
    ],
    [
      "a response's content blocks",
      { content: [{ type: 'text', text: 'From a server' }] },
      'From a server',
    ],
    ['any other object, as JSON', { filePath: 'a.ts' }, '{\n  "filePath": "a.ts"\n}'],
    [
      'nothing for blocks with no text, as an image',
      [{ type: 'image', source: { type: 'base64', data: 'iVBORw0KGgo' } }],
      '',
    ],
    [
      "nothing for a read image's data",
      { type: 'image', file: { base64: 'iVBORw0KGgo', type: 'image/png' } },
      '',
    ],
  ])('is %s', (_, response, text) => {
    expect(toolResultText(response)).toBe(text);
  });
});

describe('secrets in a tool call result', () => {
  it.each([
    [
      "an authorization header's bearer token",
      'curl -H "Authorization: Bearer abc.def-123" https://api',
      'curl -H "Authorization: Bearer [redacted]" https://api',
    ],
    ['a model key', 'KEY=sk-ant-api03-AbC_12-xyz789 node', 'KEY=sk-ant-[redacted] node'],
    ["a git host's personal token", 'token ghp_1234567890abcdefABCDEF', 'token ghp_[redacted]'],
    ["a git host's sign-in token", 'gho_1234567890abcdef', 'gho_[redacted]'],
    [
      "a git host's app token",
      'x-access-token:ghs_1234567890abcdef@host',
      'x-access-token:ghs_[redacted]@host',
    ],
    ["a git host's fine-grained token", 'github_pat_11ABC_defGHI123', 'github_pat_[redacted]'],
  ])('mask %s, keeping its kind', (_, text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted);
  });

  it('leave text without one as it is, as a word that only starts like a token', () => {
    const text = 'Bearer of news: ghp_short, sk-ant- and Authorization: Basic abc';

    expect(redactSecrets(text)).toBe(text);
  });

  it('are masked before the cut, so no part of one is left where the kept start ends', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const text = `${'x'.repeat(transcriptEntryHeadLength - 10)}${token}${'y'.repeat(5_000)}`;

    expect(keptToolResult(text).slice(0, transcriptEntryHeadLength)).toBe(
      `${'x'.repeat(transcriptEntryHeadLength - 10)}ghp_[redac`,
    );
  });
});
