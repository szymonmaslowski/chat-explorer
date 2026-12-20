import type { LocationQuery } from 'vue-router';

// The two parts of a fork's page: its Brief, and its conversation.
export type ForkPageView = 'brief' | 'thread';

// A link to a message, a comment or a bookmark points into the Thread.
const threadAnchors = ['#m-', '#c-', '#b-'];
export const pointsIntoThread = (hash: string) =>
  threadAnchors.some((anchor) => hash.startsWith(anchor));

// The part a fork's page shows: the one `?view=` names, or the Thread for a page opened by a link
// into it, or else the Brief, which every fork opens on.
export function forkPageView(query: LocationQuery, openedIntoThread: boolean): ForkPageView {
  if (query.view === 'brief' || query.view === 'thread') return query.view;
  return openedIntoThread ? 'thread' : 'brief';
}

// Where the user goes on to write, as after making a fork: its Thread, which has the reply box.
export const threadQuery = { view: 'thread' } as const;
