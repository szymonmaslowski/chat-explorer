import type { LocationQuery } from 'vue-router';

// The parts of a fork's page: its Brief, its conversation, and its factory runs.
export type ForkPageView = 'brief' | 'thread' | 'factory';

// A fork's page shows its Thread, and its Brief or its factory runs only on demand: from their
// buttons, or a link that names them with `?view=brief` or `?view=factory` (and `&run=` for one
// run). Nothing is remembered.
export function forkPageView(query: LocationQuery): ForkPageView {
  return query.view === 'brief' || query.view === 'factory' ? query.view : 'thread';
}
