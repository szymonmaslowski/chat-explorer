import type { BoardBefore } from '@shared/requests';
import type { ArrangeBoardInput, BoardColumn, Fork } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { boardChange, ordinal, withColumnNames } from '../src/lib/board-requests';

function fork(id: string, column: string | null, position: number, archived = false): Fork {
  return {
    id,
    explorationId: 'chat_x',
    parentForkId: 'fork_main',
    boardColumnId: column,
    boardPosition: position,
    createdAt: position,
    archivedAt: archived ? 1 : null,
  } as Fork;
}

const system = { id: 'col0000sys', name: 'System' };
const later = { id: 'col000late', name: 'Later' };
const columns: BoardColumn[] = [system, later];
// System holds a and b, with an archived fork between them; c and d have no column.
const forks = new Map(
  [
    fork('fork_a', system.id, 0),
    fork('fork_old', system.id, 1, true),
    fork('fork_b', system.id, 2),
    fork('fork_c', null, 0),
    fork('fork_d', null, 1),
  ].map((each) => [each.id, each]),
);
const page = { forks, columns, live: true };

describe('the before and after of a board request', () => {
  it.each<[string, ArrangeBoardInput, BoardBefore | undefined, string | null, string]>([
    [
      'a fork moved after another, counting only the forks the board shows',
      { action: 'move_fork', forkId: 'fork_d', column: 'System', afterForkId: 'fork_a' },
      { action: 'move_fork', forkId: 'fork_d', column: null, place: 2 },
      'Ungrouped, 2nd',
      'System, 2nd',
    ],
    [
      'a fork moved last into a column named by id',
      { action: 'move_fork', forkId: 'fork_c', column: system.id },
      { action: 'move_fork', forkId: 'fork_c', column: null, place: 1 },
      'Ungrouped, 1st',
      'System, 3rd',
    ],
    [
      'a fork moved to Ungrouped on a card from before the board was recorded',
      { action: 'move_fork', forkId: 'fork_a', column: null },
      undefined,
      null,
      'Ungrouped, 3rd',
    ],
    [
      'a fork whose recorded place is about another fork, after an edit',
      { action: 'move_fork', forkId: 'fork_a', column: null, afterForkId: null },
      { action: 'move_fork', forkId: 'fork_b', column: system, place: 2 },
      null,
      'Ungrouped, 1st',
    ],
    [
      'a renamed column',
      { action: 'rename_column', column: later.id, name: 'Postponed' },
      { action: 'rename_column', column: later },
      'Later',
      'Postponed',
    ],
    [
      'a column moved first',
      { action: 'move_column', column: 'Later', afterColumn: null },
      { action: 'move_column', column: later, place: 2 },
      '2nd',
      '1st',
    ],
    [
      'a new column',
      { action: 'add_column', name: 'Prio' },
      undefined,
      null,
      'Prio, last on the board',
    ],
  ])('names the places of %s', (_what, input, before, from, to) => {
    expect(boardChange(input, before, page)).toEqual({ kind: 'move', from, to });
  });

  it.each<[string, ArrangeBoardInput, string]>([
    [
      'after another fork',
      { action: 'move_fork', forkId: 'fork_d', column: 'System', afterForkId: 'fork_a' },
      'System, after fork_a',
    ],
    ['last', { action: 'move_fork', forkId: 'fork_c', column: system.id }, 'System, last'],
    [
      'first',
      { action: 'move_fork', forkId: 'fork_c', column: null, afterForkId: null },
      'Ungrouped, first',
    ],
    [
      'a column after another',
      { action: 'move_column', column: 'Later', afterColumn: system.id },
      'after System',
    ],
    ['a column first', { action: 'move_column', column: 'Later', afterColumn: null }, 'first'],
  ])('names the target %s as asked once decided, not a place counted later', (_what, input, to) => {
    expect(boardChange(input, undefined, { ...page, live: false })).toEqual({
      kind: 'move',
      from: null,
      to,
    });
  });

  it('lists the forks a deleted column held, or none on an old card', () => {
    const input: ArrangeBoardInput = { action: 'delete_column', column: 'Old' };
    const before: BoardBefore = {
      action: 'delete_column',
      column: { id: 'col0000old', name: 'Old' },
      forkIds: ['fork_a', 'fork_b'],
    };

    expect([boardChange(input, before, page), boardChange(input, undefined, page)]).toEqual([
      { kind: 'deletion', forkIds: ['fork_a', 'fork_b'] },
      { kind: 'deletion', forkIds: null },
    ]);
  });
});

describe('a board request line', () => {
  it('names columns by the name they had when asked, or else the one the page knows', () => {
    const renamed = { id: later.id, name: 'Postponed' };

    const line = withColumnNames(
      `Rename ${later.id} to Postponed, then move fork_${later.id} to ${system.id}`,
      { action: 'rename_column', column: later },
      [system, renamed],
    );

    expect(line).toBe(`Rename Later to Postponed, then move fork_${later.id} to System`);
  });
});

describe('ordinal', () => {
  it.each([
    [1, '1st'],
    [2, '2nd'],
    [3, '3rd'],
    [4, '4th'],
    [11, '11th'],
    [12, '12th'],
    [13, '13th'],
    [21, '21st'],
    [112, '112th'],
  ])('writes %i as %s', (place, written) => {
    expect(ordinal(place)).toBe(written);
  });
});
