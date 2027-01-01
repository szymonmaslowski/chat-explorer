import type { ExplorationListItem } from '@shared/types';
import { reactive } from 'vue';
import { readList } from './local-store';

export interface KnownChat {
  title: string;
  archived: boolean;
}

// The chats the chat list has shown on this device, so a chip can name a chat other than the open
// one, also where the list is not on the page, as on a phone.
export const knownChats = reactive(new Map<string, KnownChat>());

// An entry changes only when what a chip shows changes, so a list reload leaves chips as they are.
function remember(item: ExplorationListItem) {
  const archived = item.archivedAt !== null;
  const known = knownChats.get(item.id);
  if (known?.title === item.title && known.archived === archived) return;
  knownChats.set(item.id, { title: item.title, archived });
}

export const rememberChats = (items: ExplorationListItem[]) => items.forEach(remember);

// A stored list can arrive after the daemon's, so it never replaces a chat already known.
export const rememberStoredChats = (items: ExplorationListItem[]) =>
  items.filter((item) => !knownChats.has(item.id)).forEach(remember);

export async function rememberChatsOfDevice() {
  for (const key of ['chats', 'archived']) rememberStoredChats((await readList(key)) ?? []);
}
