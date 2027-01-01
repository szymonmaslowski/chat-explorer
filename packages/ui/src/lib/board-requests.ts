import type { BoardBefore } from '@shared/requests';
import type { ArrangeBoardInput, BoardColumn, Fork } from '@shared/types';
import { archivedForkIds, boardLayout } from './board';

// What a board request changes, in words: where things were when the agent asked and where they
// go, or the forks a deleted column sends to Ungrouped. Cards made before the daemon recorded the
// board have a null `from` or `forkIds`. `to` may name a fork by its id, for a chip.
export type BoardChange =
  | { kind: 'move'; from: string | null; to: string }
  | { kind: 'deletion'; forkIds: string[] | null };

const ordinalSuffixes: Record<number, string> = { 1: 'st', 2: 'nd', 3: 'rd' };

export function ordinal(place: number) {
  const tens = place % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (ordinalSuffixes[place % 10] ?? 'th');
  return `${place}${suffix}`;
}

// A board request's line, with the columns it names by id shown by their names: as they were
// when the agent asked, or else as the page knows them.
export function withColumnNames(
  line: string,
  before: BoardBefore | undefined,
  columns: BoardColumn[],
) {
  const names = new Map(columns.map((column) => [column.id, column.name]));
  if (before?.column) names.set(before.column.id, before.column.name);
  let text = line;
  for (const [id, name] of names) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}\\b`, 'g'), () => name);
  }
  return text;
}

// A column named by its id or by its name, as the agent may name it.
const columnNamed = (columns: BoardColumn[], reference: string | null | undefined) =>
  columns.find((column) => column.id === reference) ??
  columns.find((column) => column.name === reference);

// The recorded board, when it is about what the request now names: an edit may have changed that.
function matching(input: ArrangeBoardInput, before: BoardBefore | undefined) {
  if (!before || before.action !== input.action) return undefined;
  if (before.action === 'move_fork') return before.forkId === input.forkId ? before : undefined;
  return input.column === before.column.id || input.column === before.column.name
    ? before
    : undefined;
}

// While the card waits (`live`), a target place is counted on the board as it is now. Once
// decided, the board moves on, so the card names the target as asked instead: a count made later
// would rewrite the record.
export function boardChange(
  input: ArrangeBoardInput,
  recorded: BoardBefore | undefined,
  page: { forks: Map<string, Fork>; columns: BoardColumn[]; live: boolean },
): BoardChange {
  const before = matching(input, recorded);
  const column = columnNamed(page.columns, input.column);
  switch (input.action) {
    case 'add_column':
      return { kind: 'move', from: null, to: `${input.name ?? ''}, last on the board` };
    case 'rename_column':
      return {
        kind: 'move',
        from: before?.action === 'rename_column' ? before.column.name : null,
        to: input.name ?? '',
      };
    case 'delete_column':
      return {
        kind: 'deletion',
        forkIds: before?.action === 'delete_column' ? before.forkIds : null,
      };
    case 'move_column': {
      const others = page.columns.filter((each) => each.id !== column?.id);
      const anchor = input.afterColumn ? columnNamed(others, input.afterColumn) : undefined;
      const anchorName = anchor?.name ?? input.afterColumn;
      const to = !input.afterColumn
        ? page.live
          ? ordinal(1)
          : 'first'
        : page.live && anchor
          ? `${ordinal(others.indexOf(anchor) + 2)}, after ${anchorName}`
          : `after ${anchorName}`;
      return {
        kind: 'move',
        from: before?.action === 'move_column' ? ordinal(before.place) : null,
        to,
      };
    }
    case 'move_fork': {
      const target = input.column ? (column?.name ?? input.column) : 'Ungrouped';
      const place = page.live ? forkPlace(input, column, page) : null;
      const asked =
        input.afterForkId === null
          ? 'first'
          : input.afterForkId === undefined
            ? 'last'
            : `after ${input.afterForkId}`;
      return {
        kind: 'move',
        from:
          before?.action === 'move_fork'
            ? `${before.column?.name ?? 'Ungrouped'}, ${ordinal(before.place)}`
            : null,
        to: `${target}, ${place === null ? asked : ordinal(place)}`,
      };
    }
  }
}

// Where the fork lands among the forks the board shows, counted without it; null when the fork
// it goes after isn't there.
function forkPlace(
  input: ArrangeBoardInput,
  column: BoardColumn | undefined,
  page: { forks: Map<string, Fork>; columns: BoardColumn[] },
) {
  if (input.column && !column) return null;
  const layout = boardLayout(page.forks.values(), page.columns, archivedForkIds(page.forks), false);
  const lane = column
    ? (layout.columns.find((view) => view.column.id === column.id)?.forks ?? [])
    : layout.ungrouped;
  const others = lane.filter((fork) => fork.id !== input.forkId).map((fork) => fork.id);
  if (input.afterForkId === null) return 1;
  if (input.afterForkId === undefined) return others.length + 1;
  const anchor = others.indexOf(input.afterForkId);
  return anchor === -1 ? null : anchor + 2;
}
