import type { ActionRequest } from '@shared/requests';
import type { Fork, ForkRun, MessageHead } from '@shared/types';

// A request waiting for the reader's approval matters more than an unseen answer.
export type Attention = 'unread' | 'request';

export const strongestAttention = (attentions: (Attention | null | undefined)[]) =>
  attentions.includes('request')
    ? ('request' as const)
    : attentions.includes('unread')
      ? ('unread' as const)
      : undefined;

export const isUnread = (message: Pick<MessageHead, 'role' | 'readAt'>) =>
  message.role === 'assistant' && message.readAt === null;

// A stopped turn handled the fork's last message without answering it. Updates of the fork after
// that message answer nothing, so it still waits behind them.
export function awaitsAnswer(
  fork: Fork,
  messages: Map<string, MessageHead>,
  run: ForkRun | undefined,
) {
  const lastId = fork.tipMessageId ?? fork.baseMessageId;
  let last = lastId ? messages.get(lastId) : undefined;
  while (last?.kind === 'update' && last.forkId === fork.id) {
    last = last.parentId ? messages.get(last.parentId) : undefined;
  }
  return last?.role === 'user' && last.id !== run?.handledUpTo;
}

// A fork the terminal session holds follows the session's state rather than its run, and so does
// the main fork until a runner has run it, since the terminal answers the main fork.
export const followsSession = (fork: Fork, run: ForkRun | undefined) =>
  Boolean(run?.heldByTerminal) || (!run && fork.parentForkId === null);

// The run a fork's status shows, with an unanswered message as waiting, and where its factory run
// is while it builds or works. Undefined for a fork that follows the session's state instead.
export function shownRun(fork: Fork, messages: Map<string, MessageHead>, run: ForkRun | undefined) {
  if (followsSession(fork, run)) return undefined;
  const status = run?.status ?? 'idle';
  return {
    status,
    awaitingAnswer: awaitsAnswer(fork, messages, run),
    factoryDetail:
      status === 'building' || status === 'working' ? (run?.statusDetail ?? null) : null,
  };
}

// While a runner is set up but offline, the terminal session answers only the main fork, so the
// others wait for the runner until the user hands one to the session. A run the runner was working
// on when it went counts as waiting too: an online runner would hold a live lease on it.
export function waitsForOfflineRunner(input: {
  fork: Fork;
  run: ForkRun | null;
  awaitingAnswer: boolean;
  runnerOffline: boolean;
}) {
  const { fork, run } = input;
  return (
    input.runnerOffline &&
    input.awaitingAnswer &&
    fork.parentForkId !== null &&
    (!run || (run.status !== 'failed' && !run.heldByTerminal))
  );
}

// A fork needs the reader when Claude answered there unseen, or asked for approval.
export function forkAttention(input: {
  forks: Map<string, Fork>;
  messages: Map<string, MessageHead>;
  forkRuns: Map<string, ForkRun>;
  requests?: Map<string, ActionRequest>;
}) {
  const attention = new Map<string, Attention>();
  for (const request of input.requests?.values() ?? []) {
    if (request.status === 'waiting') attention.set(request.forkId, 'request');
  }
  for (const message of input.messages.values()) {
    if (isUnread(message) && !attention.has(message.forkId)) {
      attention.set(message.forkId, 'unread');
    }
  }
  return attention;
}
