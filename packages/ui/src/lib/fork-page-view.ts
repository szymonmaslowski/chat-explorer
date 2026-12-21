import type { LocationQuery } from 'vue-router';

// The two parts of a fork's page: its Brief, and its conversation.
export type ForkPageView = 'brief' | 'thread';

// A link to a message, a comment or a bookmark points into the Thread.
const threadAnchors = ['#m-', '#c-', '#b-'];
export const pointsIntoThread = (hash: string) =>
  threadAnchors.some((anchor) => hash.startsWith(anchor));

// Each fork's page remembers, on this device, the part it showed last. Keyed by the page's path,
// which the router knows too, so it scrolls the same page the same way.
const storageKey = (path: string) => `fork-view:${path}`;

export function rememberedView(path: string): ForkPageView | null {
  try {
    const stored = localStorage.getItem(storageKey(path));
    return stored === 'brief' || stored === 'thread' ? stored : null;
  } catch {
    return null;
  }
}

export function rememberView(path: string, view: ForkPageView) {
  try {
    localStorage.setItem(storageKey(path), view);
  } catch {
    // A device that keeps nothing opens the page on its Brief next time.
  }
}

// The part a fork's page shows: the one `?view=` names, or the Thread for a page opened by a link
// into it, or the part it showed last, or else the Brief, which a fork opens on the first time.
export function forkPageView(
  query: LocationQuery,
  openedIntoThread: boolean,
  remembered: ForkPageView | null,
): ForkPageView {
  if (query.view === 'brief' || query.view === 'thread') return query.view;
  if (openedIntoThread) return 'thread';
  return remembered ?? 'brief';
}

// Where the user goes on to write, as after making a fork: its Thread, which has the reply box.
export const threadQuery = { view: 'thread' } as const;
