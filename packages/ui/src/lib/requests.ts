import {
  waitingItems,
  type ActionRequest,
  type RequestAction,
  type RequestItem,
} from '@shared/requests';
import type { MessageHead } from '@shared/types';

// Where each of a fork's request cards shows: after the message Claude asked under and the
// answers that follow it, before the next message of the user's. One whose message isn't on the
// path shows at the end.
export const endOfFork = 'end';

export function requestPlacement(requests: ActionRequest[], path: MessageHead[]) {
  const index = new Map(path.map((message, position) => [message.id, position]));
  const placed = new Map<string, ActionRequest[]>();
  for (const request of [...requests].sort((a, b) => a.createdAt - b.createdAt)) {
    let at = request.afterMessageId === null ? undefined : index.get(request.afterMessageId);
    let key = endOfFork;
    if (at !== undefined) {
      while (path[at + 1]?.role === 'assistant') at += 1;
      key = path[at]!.id;
    }
    placed.set(key, [...(placed.get(key) ?? []), request]);
  }
  return placed;
}

// A card with an item no one has decided yet, though others may be.
const hasWaitingItems = (request: ActionRequest) => waitingItems(request).length > 0;

export const waitingRequests = (requests: Iterable<ActionRequest>, forkId: string) =>
  [...requests]
    .filter((request) => request.forkId === forkId && hasWaitingItems(request))
    .sort((a, b) => a.createdAt - b.createdAt);

// Forks with a card waiting for the user, by id.
export function forksWithWaitingRequests(requests: Iterable<ActionRequest>) {
  const forkIds = new Set<string>();
  for (const request of requests) if (hasWaitingItems(request)) forkIds.add(request.forkId);
  return forkIds;
}

// The items waiting for the user on these cards.
export const waitingItemCount = (requests: readonly ActionRequest[]) =>
  requests.reduce((total, request) => total + waitingItems(request).length, 0);

// A message as a branch point: who wrote it, when, and its first words when the page has them.
export function branchPointLabel(message: MessageHead, bodies: Map<string, string>) {
  const who = message.role === 'assistant' ? "Claude's answer" : 'Your message';
  const words = bodies.get(message.id)?.replace(/\s+/g, ' ').trim().slice(0, 60);
  return `${who} · ${when(message.createdAt)}${words ? ` · ${words}` : ''}`;
}

// The time of day, with the date when it isn't today, so messages of a long fork stay apart.
function when(at: number, now = new Date()) {
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) return time(at);
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time(at)}`;
}

const time = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function decisionSummary(request: ActionRequest) {
  if (request.status === 'waiting') {
    const count = request.items.length;
    const waiting = waitingItems(request).length;
    if (waiting < count) return `${count - waiting} of ${count} decided · ${waiting} waiting`;
    return `${count} request${count === 1 ? '' : 's'} · waiting for you`;
  }
  const at = request.decidedAt === null ? '' : ` · ${time(request.decidedAt)}`;
  if (request.status === 'rejected') return `Rejected${at}`;
  // The card waits for the end of the turn that asked, so its new fork starts after the answer.
  // Its other items wait with it and run after the fork, in order.
  if (request.deferred) {
    const by =
      request.decidedBy === 'autonomous' ? 'Allowed by the autonomous setting' : 'Approved';
    return `${by} · runs when Claude finishes answering${at}`;
  }
  const done = request.items.filter((item) => item.outcome === 'done').length;
  // The autonomous setting approves nothing: it runs its one item, which may fail or not run.
  if (request.decidedBy === 'autonomous') {
    const verdict =
      done > 0 ? 'Done' : request.items[0]?.outcome === 'failed' ? 'Failed' : 'Not run';
    return `${verdict} by the autonomous setting${at}`;
  }
  return `Approved ${done} of ${request.items.length}${at}`;
}

export function outcomeLabel(item: RequestItem, deferred = false) {
  if (deferred && item.outcome === null) return 'Runs when Claude finishes answering';
  switch (item.outcome) {
    case 'done':
      return 'Done';
    case 'failed':
      return `Failed: ${item.detail ?? ''}`.trim();
    case 'skipped':
      return item.detail ?? 'Not run';
    case 'unticked':
      return 'Not requested';
    case 'rejected':
      // Rejected along with the item that was to create what it works on, when it says so.
      return item.detail ?? 'Rejected';
    default:
      return '';
  }
}

// A card with nothing left for the user to decide, and nothing left to run: an approved card that
// waits for the asking turn to end stays open, saying so, until it has run.
export const isHandled = (request: ActionRequest) => !hasWaitingItems(request) && !request.deferred;

// The cards at one spot of the conversation, in order: each run of handled cards next to each
// other is one group, and a card still waiting, or one kept open, stands alone between them.
export type RequestSegment =
  { kind: 'card'; request: ActionRequest } | { kind: 'group'; requests: ActionRequest[] };

export function requestSegments(requests: readonly ActionRequest[], keptOpen: ReadonlySet<string>) {
  const segments: RequestSegment[] = [];
  for (const request of requests) {
    const last = segments.at(-1);
    if (!isHandled(request) || keptOpen.has(request.id)) {
      segments.push({ kind: 'card', request });
    } else if (last?.kind === 'group') {
      last.requests.push(request);
    } else {
      segments.push({ kind: 'group', requests: [request] });
    }
  }
  return segments;
}

const kindNames: Record<RequestAction['kind'], [one: string, many: string]> = {
  fork: ['new fork', 'new forks'],
  message: ['message to a fork', 'messages to forks'],
  fork_settings: ['fork settings change', 'fork settings changes'],
  fork_archive: ['fork archive or restore', 'fork archives or restores'],
  note_group: ['new note group', 'new note groups'],
  notes: ['new note', 'new notes'],
  note_update: ['note update', 'note updates'],
  note_group_change: ['note move', 'note moves'],
  note_category: ['category change', 'category changes'],
  note_deletion: ['note deletion', 'note deletions'],
  board: ['board change', 'board changes'],
};

// What a group of cards asked for, by kind, in the order the kinds first come: "3 note moves,
// 1 new note".
export function kindsSummary(requests: ActionRequest[]) {
  const counts = new Map<RequestAction['kind'], number>();
  for (const item of requests.flatMap((request) => request.items)) {
    const action = item.final ?? item.original;
    const count = action.kind === 'notes' ? action.notes.length : 1;
    counts.set(action.kind, (counts.get(action.kind) ?? 0) + count);
  }
  return [...counts]
    .map(([kind, count]) => `${count} ${kindNames[kind][count === 1 ? 0 : 1]}`)
    .join(', ');
}

// Who decided a group, and when: "By Autonomous · 18:13", or with a range over minutes.
export function deciderSummary(requests: ActionRequest[]) {
  const deciders = new Set(requests.map((request) => request.decidedBy));
  const by =
    deciders.has('user') && deciders.has('autonomous')
      ? 'By you and Autonomous'
      : deciders.has('autonomous')
        ? 'By Autonomous'
        : 'By you';
  const times = requests
    .map((request) => request.decidedAt)
    .filter((at): at is number => at !== null);
  if (times.length === 0) return by;
  const [first, last] = [Math.min(...times), Math.max(...times)];
  const sameDay = new Date(first).toDateString() === new Date(last).toDateString();
  if (sameDay && time(first) === time(last)) return `${by} · ${when(first)}`;
  return `${by} · ${when(first)}–${sameDay ? time(last) : when(last)}`;
}

// The outcomes worth seeing without opening a group, with how many items of its cards had each.
export function problemCounts(requests: ActionRequest[]) {
  const items = requests.flatMap((request) => request.items);
  const count = (outcome: RequestItem['outcome']) =>
    items.filter((item) => item.outcome === outcome).length;
  return [
    { outcome: 'failed', label: 'failed', count: count('failed') },
    { outcome: 'rejected', label: 'rejected', count: count('rejected') },
    { outcome: 'skipped', label: 'not run', count: count('skipped') },
  ].filter((problem) => problem.count > 0);
}
