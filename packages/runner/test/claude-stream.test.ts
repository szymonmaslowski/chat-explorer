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

describe('reading background tasks from Claude Code stream-json', () => {
  const system = (subtype: string, fields: object) =>
    JSON.stringify({ type: 'system', subtype, session_id: 's', ...fields });

  it('reads a task that started, with what it runs', () => {
    const line = system('task_started', { task_id: 'b1', description: 'pnpm test --watch' });

    expect(parseClaudeStreamLine(line)).toEqual([
      { type: 'task-started', taskId: 'b1', command: 'pnpm test --watch' },
    ]);
  });

  it('reads the tasks still running whenever they change', () => {
    const line = system('background_tasks_changed', {
      tasks: [
        { task_id: 'b1', description: 'pnpm test --watch' },
        { id: 'b2', command: 'sleep 600' },
      ],
    });

    expect(parseClaudeStreamLine(line)).toEqual([
      {
        type: 'tasks-changed',
        tasks: [
          { taskId: 'b1', command: 'pnpm test --watch' },
          { taskId: 'b2', command: 'sleep 600' },
        ],
      },
    ]);
  });

  it('reads no running tasks from an empty list, which says none runs', () => {
    expect(parseClaudeStreamLine(system('background_tasks_changed', { tasks: [] }))).toEqual([
      { type: 'tasks-changed', tasks: [] },
    ]);
  });

  it.each([
    ['a list under a name it does not know', { running: [{ task_id: 'b1' }] }],
    ['a task that has no id', { tasks: [{ task_id: 'b1' }, { description: 'sleep 600' }] }],
  ])('reads nothing from a change of the running tasks with %s', (_shape, fields) => {
    expect(parseClaudeStreamLine(system('background_tasks_changed', fields))).toEqual([]);
  });

  it('reads the notice of a task that ended', () => {
    const line = system('task_notification', {
      task_id: 'b1',
      status: 'completed',
      summary: 'Done',
    });

    expect(parseClaudeStreamLine(line)).toEqual([{ type: 'task-ended', taskId: 'b1' }]);
  });

  it('reads nothing from a task event that names no task', () => {
    expect(parseClaudeStreamLine(system('task_started', { description: 'x' }))).toEqual([]);
  });
});
