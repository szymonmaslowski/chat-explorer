import { referenceHref, type Reference, type ReferenceLookup } from '@shared/references';
import { computed, type ComputedRef } from 'vue';
import { openExploration, type ExplorationState } from '../stores/exploration';
import { knownChats, type KnownChat } from './known-chats';

interface ForkChipFacts {
  title: string;
  archived: boolean;
  main: boolean;
}

const sameFacts = (left: ForkChipFacts, right: ForkChipFacts) =>
  left.title === right.title && left.archived === right.archived && left.main === right.main;

// Only what a chip shows or links to, so a fork changing in any other way, such as a new message
// in it, leaves every rendered message as it was.
type ForksOf = Pick<ExplorationState, 'forks'>;
const factsByChat = new WeakMap<ForksOf, ComputedRef<Map<string, ForkChipFacts>>>();
export function forkFacts(state: ForksOf) {
  let facts = factsByChat.get(state);
  if (!facts) {
    facts = computed<Map<string, ForkChipFacts>>((previous) => {
      const next = new Map<string, ForkChipFacts>();
      for (const [id, fork] of state.forks) {
        next.set(id, {
          title: fork.summary,
          archived: fork.archivedAt !== null,
          main: fork.parentForkId === null,
        });
      }
      const unchanged =
        previous?.size === next.size &&
        [...next].every(([id, value]) => {
          const before = previous.get(id);
          return before !== undefined && sameFacts(before, value);
        });
      return unchanged ? previous : next;
    });
    factsByChat.set(state, facts);
  }
  return facts;
}

// What a chat chip shows of the open chat, the same object while that stays, so a change of its
// summary or settings leaves every rendered message as it was.
type ChatOf = Pick<ExplorationState, 'exploration'>;
const openChatByState = new WeakMap<ChatOf, ComputedRef<KnownChat | null>>();
export function openChatFacts(state: ChatOf) {
  let facts = openChatByState.get(state);
  if (!facts) {
    facts = computed<KnownChat | null>((previous) => {
      if (!state.exploration) return null;
      const next = {
        title: state.exploration.title,
        archived: state.exploration.archivedAt !== null,
      };
      return previous?.title === next.title && previous.archived === next.archived
        ? previous
        : next;
    });
    openChatByState.set(state, facts);
  }
  return facts;
}

// What a reference names that this page knows: a fork of the open chat, whose forks are the ones
// loaded, or a chat: the open one, or one the chat list has shown.
export function referenceLookup(explorationId: string): ReferenceLookup {
  return (reference: Reference) => {
    if (reference.kind === 'chat') {
      const open =
        reference.id === explorationId ? openChatFacts(openExploration(explorationId)).value : null;
      const chat = open ?? knownChats.get(reference.id);
      if (!chat) return null;
      return {
        title: chat.title,
        href: referenceHref('chat', reference.id, reference.id),
        muted: chat.archived,
      };
    }
    if (reference.kind !== 'fork') return null;
    if (reference.chatId !== null && reference.chatId !== explorationId) return null;
    const facts = forkFacts(openExploration(explorationId)).value.get(reference.id);
    if (!facts) return null;
    return {
      title: facts.title,
      href: referenceHref('fork', explorationId, reference.id, {
        main: facts.main,
        hash: reference.hash,
      }),
      muted: facts.archived,
    };
  };
}
