import type { BoardColumn, Fork, ForkRun, RunStatus, SessionStatus } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  archivedForkIds,
  boardLayout,
  dropAnchor,
  graphForkIds,
  workingForkIds,
} from '../src/lib/board';

function fork(id: string, parent: string | null, column: string | null, position: number): Fork {
  return {
    id,
    explorationId: 'chat_x',
    parentForkId: parent,
    boardColumnId: column,
    boardPosition: position,
    createdAt: position,
    archivedAt: null,
  } as Fork;
}

const columns: BoardColumn[] = [
  { id: 'c1', name: 'system' },
  { id: 'c2', name: 'UX' },
];

describe('boardLayout', () => {
  const forks = [
    fork('main', null, null, 0),
    fork('a', 'main', 'c1', 1),
    fork('b', 'main', 'c1', 0),
    fork('c', 'main', null, 2),
    fork('d', 'main', 'gone', 3),
  ];

  it('orders each column by place and puts the main fork apart', () => {
    const layout = boardLayout(forks, columns, new Set(), false);
    expect(layout.main?.id).toBe('main');
    expect(layout.columns.map((view) => view.forks.map((each) => each.id))).toEqual([
      ['b', 'a'],
      [],
    ]);
  });

  it('treats a fork of a column that no longer exists as ungrouped', () => {
    expect(boardLayout(forks, columns, new Set(), false).ungrouped.map((f) => f.id)).toEqual([
      'c',
      'd',
    ]);
  });

  it('shows only archived forks, in the columns that hold one, keeping their order', () => {
    const layout = boardLayout(forks, columns, new Set(['a', 'd']), true);
    expect(layout.columns.map((view) => view.column.id)).toEqual(['c1']);
    expect(layout.columns[0]!.forks.map((f) => f.id)).toEqual(['a']);
    expect(layout.ungrouped.map((f) => f.id)).toEqual(['d']);
  });

  it('with the working filter, shows only working forks and keeps every column', () => {
    const layout = boardLayout(forks, columns, new Set(['b']), false, new Set(['b', 'c']));
    expect(layout.main).toBeNull();
    expect(layout.columns.map((view) => [view.column.id, view.forks.map((f) => f.id)])).toEqual([
      ['c1', ['b']],
      ['c2', []],
    ]);
    expect(layout.ungrouped.map((f) => f.id)).toEqual(['c']);
  });

  it('with the working filter, keeps the main fork and the Ungrouped section while they apply', () => {
    const layout = boardLayout(forks, columns, new Set(), false, new Set(['main']));
    expect(layout.main?.id).toBe('main');
    expect(layout.ungrouped).toEqual([]);
    expect(layout.hasUngrouped).toBe(true);
  });

  it('hides archived forks in the normal view but keeps their column', () => {
    const layout = boardLayout(forks, columns, new Set(['a']), false);
    expect(layout.columns[0]!.forks.map((f) => f.id)).toEqual(['b']);
    expect(layout.columns).toHaveLength(2);
  });
});

describe('workingForkIds', () => {
  const forks = new Map([
    ['main', fork('main', null, null, 0)],
    ['a', fork('a', 'main', null, 1)],
  ]);
  const run = (forkId: string, status: RunStatus, heldByTerminal = false) =>
    [forkId, { forkId, status, heldByTerminal } as ForkRun] as const;

  it.each<[string, (readonly [string, ForkRun])[], boolean, SessionStatus, string[], string[]]>([
    ['a fork whose run works', [run('a', 'working')], false, 'detached', [], ['a']],
    [
      'the main fork with no run while an attached session works',
      [],
      true,
      'working',
      [],
      ['main'],
    ],
    ['no fork while the session works without a terminal', [], false, 'working', [], []],
    ['no fork while the attached session listens', [], true, 'listening', [], []],
    [
      'a fork the working session holds, its run idle',
      [run('main', 'idle'), run('a', 'idle', true)],
      true,
      'working',
      [],
      ['a'],
    ],
    [
      'no fork waiting for the limit, while the session works',
      [run('main', 'waiting_limit')],
      true,
      'working',
      [],
      [],
    ],
    [
      'a fork with an active factory run, its own turn ended',
      [run('a', 'idle')],
      false,
      'detached',
      ['a'],
      ['a'],
    ],
    [
      'forks with an active factory run alongside those working',
      [run('main', 'working')],
      false,
      'detached',
      ['a'],
      ['a', 'main'],
    ],
    ['no fork of another chat with an active factory run', [], false, 'detached', ['b'], []],
  ])('counts %s', (_situation, runs, terminalAttached, sessionStatus, factoryForkIds, expected) => {
    const working = workingForkIds({
      forks,
      forkRuns: new Map(runs),
      terminalAttached,
      sessionStatus,
      factoryForkIds: new Set(factoryForkIds),
    });

    expect([...working].sort()).toEqual(expected);
  });
});

describe('graphForkIds', () => {
  // main → a (archived) → b → c (archived), and main → d.
  const forks = new Map(
    [
      fork('main', null, null, 0),
      { ...fork('a', 'main', null, 1), archivedAt: 5 },
      fork('b', 'a', null, 2),
      { ...fork('c', 'b', null, 3), archivedAt: 6 },
      fork('d', 'main', null, 4),
    ].map((each) => [each.id, each]),
  );

  it('counts only the forks archived themselves', () => {
    expect([...archivedForkIds(forks)].sort()).toEqual(['a', 'c']);
  });

  it('shows the live forks, with an archived fork above one kept to hold the branch', () => {
    expect([...graphForkIds(forks, false)].sort()).toEqual(['a', 'b', 'd', 'main']);
  });

  it('shows the archived forks, with the live forks above them', () => {
    expect([...graphForkIds(forks, true)].sort()).toEqual(['a', 'b', 'c', 'main']);
  });
});

describe('dropAnchor', () => {
  it('names the card to drop after, ignoring the dragged one', () => {
    expect(dropAnchor(['a', 'b', 'c'], 'b', 0)).toBeNull();
    expect(dropAnchor(['a', 'b', 'c'], 'b', 1)).toBe('a');
    expect(dropAnchor(['a', 'b', 'c'], 'a', 2)).toBe('c');
    expect(dropAnchor(['a', 'b', 'c'], 'a', 99)).toBe('c');
    expect(dropAnchor([], 'x', 0)).toBeNull();
  });
});
