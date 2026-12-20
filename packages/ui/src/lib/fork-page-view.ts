import type { LocationQuery } from 'vue-router';

// The two parts of a fork's page: its Brief, and its conversation.
export type ForkPageView = 'brief' | 'thread';

// The part a fork's page shows, from `?view=`.
export function forkPageView(query: LocationQuery): ForkPageView {
  return query.view === 'brief' ? 'brief' : 'thread';
}
