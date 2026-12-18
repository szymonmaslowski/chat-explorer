import type { ActionRequest, RequestItem } from '@shared/requests';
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

export const waitingRequests = (requests: Iterable<ActionRequest>, forkId: string) =>
  [...requests]
    .filter((request) => request.forkId === forkId && request.status === 'waiting')
    .sort((a, b) => a.createdAt - b.createdAt);

// Forks with a card waiting for the user, by id.
export function forksWithWaitingRequests(requests: Iterable<ActionRequest>) {
  const forkIds = new Set<string>();
  for (const request of requests) if (request.status === 'waiting') forkIds.add(request.forkId);
  return forkIds;
}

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
    return `${count} request${count === 1 ? '' : 's'} · waiting for you`;
  }
  const at = request.decidedAt === null ? '' : ` · ${time(request.decidedAt)}`;
  if (request.status === 'rejected') return `Rejected${at}`;
  // The new fork waits for the end of the turn that asked, to start after its answer.
  if (request.deferred) {
    const by =
      request.decidedBy === 'autonomous' ? 'Allowed by the autonomous setting' : 'Approved';
    return `${by} · starts when Claude finishes answering${at}`;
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
  if (deferred && item.outcome === null) return 'Starts when Claude finishes answering';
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
      return 'Rejected';
    default:
      return '';
  }
}
