import { describe, expect, it } from 'vitest';
import { parseClaudeStreamLine } from '../src/claude-stream.js';

describe("reading a tool call's result from Claude Code stream-json", () => {
  it("reads a tool call's result, as text, and whether it failed, leaving out a subagent's", () => {
    const result = (parent: string | null, content: unknown, isError = false) =>
      JSON.stringify({
        type: 'user',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', content, is_error: isError }] },
      });

    const events = [
      result(null, 'line one\nline two'),
      result(null, [{ type: 'text', text: 'Not found' }], true),
      result('toolu_1', 'inside a subagent'),
    ].flatMap(parseClaudeStreamLine);

    expect(events).toEqual([
      { type: 'tool-result', text: 'line one\nline two', failed: false },
      { type: 'tool-result', text: 'Not found', failed: true },
    ]);
  });

  it('gives a tool call and its result the same id, so a result goes under its step', () => {
    const call = JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        model: 'opus',
        content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'ls' } }],
      },
    });
    const result = JSON.stringify({
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'a.ts' }] },
    });

    expect([call, result].flatMap(parseClaudeStreamLine)).toEqual([
      { type: 'tool', name: 'Bash', summary: 'Running ls', id: 'toolu_9' },
      { type: 'tool-result', text: 'a.ts', failed: false, toolUseId: 'toolu_9' },
    ]);
  });
});
