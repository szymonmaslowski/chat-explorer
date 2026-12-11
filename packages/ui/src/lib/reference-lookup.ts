import type { ExplorationListItem, Note } from '@shared/types';
import { referenceHref, type Reference, type ReferenceLookup } from '@shared/references';
import { reactive } from 'vue';
import { openExploration } from '../stores/exploration';

// The chats the list has shown, by id: a chat chip can name a chat that is not open.
const knownChats = reactive(new Map<string, string>());
export function rememberChats(chats: Pick<ExplorationListItem, 'id' | 'title'>[]) {
  for (const chat of chats)
    if (knownChats.get(chat.id) !== chat.title) knownChats.set(chat.id, chat.title);
}

const firstWords = (text: string, count = 6) => text.trim().split(/\s+/).slice(0, count).join(' ');

export const noteTitle = (note: Pick<Note, 'topic' | 'description'>) =>
  note.topic || firstWords(note.description);

// What a reference names that this page knows. A fork or a note is known only in the open chat,
// since only its forks and notes are loaded; a chat, as soon as the list has shown it.
export function referenceLookup(explorationId: string): ReferenceLookup {
  return (reference: Reference) => {
    if (reference.kind === 'chat') {
      const open = openExploration(explorationId);
      const title =
        reference.id === explorationId
          ? (open.exploration?.title ?? '')
          : knownChats.get(reference.id);
      if (title === undefined) return null;
      return { title, href: referenceHref('chat', reference.id, reference.id) };
    }
    if (reference.chatId !== null && reference.chatId !== explorationId) return null;
    const state = openExploration(explorationId);
    if (reference.kind === 'fork') {
      const fork = state.forks.get(reference.id);
      if (!fork) return null;
      return {
        title: fork.summary,
        href: referenceHref('fork', explorationId, fork.id, {
          main: fork.parentForkId === null,
          hash: reference.hash,
        }),
      };
    }
    const note = state.notes.get(reference.id);
    if (!note) return null;
    return { title: noteTitle(note), href: referenceHref('note', explorationId, note.id) };
  };
}
