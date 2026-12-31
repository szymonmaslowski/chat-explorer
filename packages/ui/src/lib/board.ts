import type { BoardColumn, Fork, ForkRun, SessionStatus } from '@shared/types';
import { followsSession } from './read-state';

export const mapViews = ['board', 'graph'] as const;
export type MapView = (typeof mapViews)[number];

const viewKey = (explorationId: string) => `chat-explorer.map-view.${explorationId}`;
const archivedKey = (explorationId: string) => `chat-explorer.map-archived.${explorationId}`;
const workingKey = (explorationId: string) => `chat-explorer.board-working.${explorationId}`;

// Which view of the forks this device shows for a chat: the graph or the board.
export function readMapView(explorationId: string): MapView {
  try {
    const stored = localStorage.getItem(viewKey(explorationId));
    return mapViews.find((view) => view === stored) ?? 'board';
  } catch {
    return 'board';
  }
}

export function storeMapView(explorationId: string, view: MapView) {
  try {
    localStorage.setItem(viewKey(explorationId), view);
  } catch {}
}

// Whether this device shows the archived forks of a chat, and only those, in either view.
export function readArchivedOnly(explorationId: string) {
  try {
    return localStorage.getItem(archivedKey(explorationId)) === 'true';
  } catch {
    return false;
  }
}

export function storeArchivedOnly(explorationId: string, shown: boolean) {
  try {
    if (shown) localStorage.setItem(archivedKey(explorationId), 'true');
    else localStorage.removeItem(archivedKey(explorationId));
  } catch {}
}

// Whether this device shows only the working forks of a chat on its board.
export function readWorkingOnly(explorationId: string) {
  try {
    return localStorage.getItem(workingKey(explorationId)) === 'true';
  } catch {
    return false;
  }
}

export function storeWorkingOnly(explorationId: string, shown: boolean) {
  try {
    if (shown) localStorage.setItem(workingKey(explorationId), 'true');
    else localStorage.removeItem(workingKey(explorationId));
  } catch {}
}

// The forks at work now: those with a turn running, whether the runner or an attached terminal
// session holds it, and those whose factory run goes on after their own turn ended. A fork that
// follows the session's state works while the session does, but only with a terminal attached:
// without one, the session's state mirrors the runner across the whole chat. A fork waiting for the
// usage limit or for memory is paused, not working.
export function workingForkIds(input: {
  forks: Map<string, Fork>;
  forkRuns: Map<string, ForkRun>;
  terminalAttached: boolean;
  sessionStatus: SessionStatus;
  factoryForkIds: Set<string>;
}) {
  const sessionWorking = input.terminalAttached && input.sessionStatus === 'working';
  return new Set(
    [...input.forks.values()]
      .filter((fork) => {
        const run = input.forkRuns.get(fork.id);
        return (
          run?.status === 'working' ||
          (sessionWorking && followsSession(fork, run)) ||
          input.factoryForkIds.has(fork.id)
        );
      })
      .map((fork) => fork.id),
  );
}

// The forks archived themselves. Archiving never reaches the forks above or below one.
export function archivedForkIds(forks: Map<string, Fork>) {
  return new Set(
    [...forks.values()].filter((fork) => fork.archivedAt !== null).map((fork) => fork.id),
  );
}

// What the graph shows: the forks of the chosen state, archived or not, plus every fork above
// them of the other state, so each one still hangs from its parent and no branch is cut.
export function graphForkIds(forks: Map<string, Fork>, archivedOnly: boolean) {
  const archived = archivedForkIds(forks);
  const wanted = new Set(
    [...forks.values()]
      .filter((fork) =>
        fork.parentForkId === null ? !archivedOnly : archived.has(fork.id) === archivedOnly,
      )
      .map((fork) => fork.id),
  );
  return withAncestors(forks, wanted);
}

function withAncestors(forks: Map<string, Fork>, ids: Set<string>) {
  const shown = new Set(ids);
  for (const id of ids) {
    let parentId = forks.get(id)?.parentForkId ?? null;
    while (parentId !== null && !shown.has(parentId)) {
      shown.add(parentId);
      parentId = forks.get(parentId)?.parentForkId ?? null;
    }
  }
  return shown;
}

export interface BoardColumnView {
  column: BoardColumn;
  forks: Fork[];
}

export interface BoardLayout {
  // Null while the chat has no main fork to show, or the working filter hides it.
  main: Fork | null;
  columns: BoardColumnView[];
  ungrouped: Fork[];
  // Whether forks with no column exist at all, so the filter keeps their section in place.
  hasUngrouped: boolean;
}

const byPlace = (a: Fork, b: Fork) =>
  a.boardPosition - b.boardPosition || a.createdAt - b.createdAt;

// The board: the main fork on top, the columns left to right with their forks from the top
// down, and under them the forks with no column. With `archivedOnly`, only archived forks show,
// in the columns that hold one. Archiving never changes a fork's column or place. With
// `workingIds`, only those forks show, archived or not, and every column stays, so the board keeps
// its shape while forks start and finish.
export function boardLayout(
  forks: Iterable<Fork>,
  columns: BoardColumn[],
  archivedIds: Set<string>,
  archivedOnly: boolean,
  workingIds: Set<string> | null = null,
): BoardLayout {
  const all = [...forks];
  const placed = all.filter(
    (fork) => fork.parentForkId !== null && archivedIds.has(fork.id) === archivedOnly,
  );
  // A working archived fork shows too: it is busy, whatever the reader filed away.
  const shown = workingIds
    ? all.filter(
        (fork) =>
          fork.parentForkId !== null &&
          workingIds.has(fork.id) &&
          (!archivedOnly || archivedIds.has(fork.id)),
      )
    : placed;
  const known = new Set(columns.map((column) => column.id));
  const columnOf = (fork: Fork) =>
    fork.boardColumnId !== null && known.has(fork.boardColumnId) ? fork.boardColumnId : null;
  const inColumn = (id: string | null) =>
    shown.filter((fork) => columnOf(fork) === id).sort(byPlace);
  const views = columns.map((column) => ({ column, forks: inColumn(column.id) }));
  const main = all.find((fork) => fork.parentForkId === null) ?? null;
  return {
    main: main && (!workingIds || workingIds.has(main.id)) ? main : null,
    columns: archivedOnly ? views.filter((view) => view.forks.length > 0) : views,
    ungrouped: inColumn(null),
    hasUngrouped: placed.some((fork) => columnOf(fork) === null),
  };
}

// Where a card dropped at `index` among the shown cards of a column goes, as the fork to put it
// after (null: first). Forks the board does not show, archived ones, are skipped: the anchor is
// always a shown fork, so hidden forks keep their relative place.
export function dropAnchor(shownIds: string[], movedId: string, index: number) {
  const others = shownIds.filter((id) => id !== movedId);
  const at = Math.max(0, Math.min(index, others.length));
  return at === 0 ? null : others[at - 1]!;
}
