import { ref } from 'vue';

// Until when the reader snoozed the background-task warning of each fork. A preference of this
// device, as the theme is, so it stays in local storage and never goes to the daemon.
const storageKey = 'chat-explorer:background-task-snoozes';

function read(): Record<string, number> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return stored && typeof stored === 'object' ? (stored as Record<string, number>) : {};
  } catch {
    return {};
  }
}

const snoozes = ref(read());

export const snoozedUntil = (forkId: string) => snoozes.value[forkId] ?? null;

// Past snoozes are dropped as a new one is kept, so the list doesn't grow.
export function snooze(forkId: string, until: number, now = Date.now()) {
  const kept = Object.fromEntries(Object.entries(snoozes.value).filter(([, at]) => at > now));
  snoozes.value = { ...kept, [forkId]: until };
  try {
    localStorage.setItem(storageKey, JSON.stringify(snoozes.value));
  } catch {
    // A private window may refuse storage: the snooze then holds until the page reloads.
  }
}
