import { describe, expect, it } from 'vitest';
import { describeAction } from '@chat-explorer/shared/requests.js';
import type { ArrangeBoardInput } from '@chat-explorer/shared/types.js';

describe('the line for a board request', () => {
  it.each<[ArrangeBoardInput, string]>([
    [{ action: 'add_column', name: 'Prio' }, 'Add the column Prio'],
    [
      { action: 'rename_column', column: 'col0000001', name: 'Postponed' },
      'Rename col0000001 to Postponed',
    ],
    [{ action: 'delete_column', column: 'Old' }, 'Delete Old (its forks go to Ungrouped)'],
    [
      { action: 'move_column', column: 'UI', afterColumn: 'col0000002' },
      'Move the column UI after col0000002',
    ],
    [{ action: 'move_column', column: 'UI', afterColumn: null }, 'Move the column UI first'],
    [{ action: 'move_column', column: 'UI' }, 'Move the column UI first'],
    [
      { action: 'move_fork', forkId: 'fork_a', column: 'System', afterForkId: 'fork_b' },
      'Move fork_a to System, after fork_b',
    ],
    [
      { action: 'move_fork', forkId: 'fork_a', column: 'System', afterForkId: null },
      'Move fork_a first in System',
    ],
    [{ action: 'move_fork', forkId: 'fork_a', column: 'System' }, 'Move fork_a last in System'],
    [{ action: 'move_fork', forkId: 'fork_a', column: null }, 'Move fork_a to Ungrouped'],
  ])('says in words what %o does, keeping its ids', (input, line) => {
    expect(describeAction({ kind: 'board', input })).toBe(line);
  });
});
