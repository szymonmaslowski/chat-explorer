import type { LocationQuery } from 'vue-router';

// The two parts of a fork's page: its Brief, and its conversation.
export type ForkPageView = 'brief' | 'thread';

// A fork's page shows its Thread, and its Brief only on demand: from the toggle, or a link that
// names it with `?view=brief`. Nothing is remembered.
export function forkPageView(query: LocationQuery): ForkPageView {
  return query.view === 'brief' ? 'brief' : 'thread';
}
