import { referenceHref, type Reference, type ReferenceLookup } from '@shared/references';
import { openExploration } from '../stores/exploration';

// What a reference names that this page knows. Only forks have chips so far, and only those of the
// open chat: its forks are the ones loaded.
export function referenceLookup(explorationId: string): ReferenceLookup {
  return (reference: Reference) => {
    if (reference.kind !== 'fork') return null;
    if (reference.chatId !== null && reference.chatId !== explorationId) return null;
    const fork = openExploration(explorationId).forks.get(reference.id);
    if (!fork) return null;
    return {
      title: fork.summary,
      href: referenceHref('fork', explorationId, fork.id, {
        main: fork.parentForkId === null,
        hash: reference.hash,
      }),
      muted: fork.archivedAt !== null,
    };
  };
}
