<script setup lang="ts">
import type { ExplorationListItem } from '@shared/types';
import { onBeforeUnmount, ref, watch } from 'vue';
import { api } from '../api';
import AttentionDot from '../components/AttentionDot.vue';
import ConfirmButton from '../components/ConfirmButton.vue';
import MediaIcon from '../components/MediaIcon.vue';
import NewExploration from '../components/NewExploration.vue';
import ThemeSwitch from '../components/ThemeSwitch.vue';
import { relativeTime } from '@shared/time';
import { snoozedUntil } from '../lib/background-task-snoozes';
import { chatHasOverdueTask, overdueTaskMark } from '../lib/background-tasks';
import { chatHomePath } from '../lib/conversation';
import { rememberChats, rememberStoredChats } from '../lib/known-chats';
import { openEventStream } from '../lib/event-stream';
import { readList, writeList } from '../lib/local-store';
import { syncChats } from '../stores/offline-sync';
import { offline } from '../lib/online';

// As `sidebar`, the list sits beside the open chat, which it marks.
const props = defineProps<{
  archived?: boolean;
  sidebar?: boolean;
  currentExplorationId?: string;
}>();

// Changes come in bursts, such as an answer and its fork, so they are reloaded once.
const reloadDelayMs = 300;

const explorations = ref<ExplorationListItem[] | null>(null);
const failed = ref(false);

// The list as last seen shows at once, and offline; the daemon's then replaces it.
const listKey = () => (props.archived ? 'archived' : 'chats');
async function load() {
  const key = listKey();
  if (explorations.value === null) {
    const stored = await readList(key);
    if (stored) rememberStoredChats(stored);
    if (stored && explorations.value === null && key === listKey()) explorations.value = stored;
  }
  try {
    const fresh = await api.listExplorations(props.archived);
    rememberChats(fresh);
    if (key !== listKey()) return;
    explorations.value = fresh;
    failed.value = false;
    void writeList(key, fresh);
    if (!props.archived) syncChats(fresh);
  } catch {
    failed.value = explorations.value === null;
  }
}

watch(
  () => props.archived,
  () => {
    explorations.value = null;
    void load();
  },
  { immediate: true },
);

let reloadTimer: ReturnType<typeof setTimeout> | undefined;
const reloadSoon = () => {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(load, reloadDelayMs);
};
const stream = openEventStream({
  url: '/api/events',
  onReady: reloadSoon,
  onError: () => undefined,
  events: { 'exploration.changed': reloadSoon },
});
onBeforeUnmount(() => {
  clearTimeout(reloadTimer);
  stream.close();
});

// A task passes the limit with no event to say so: a clock moves the marks on.
const now = ref(Date.now());
const clock = setInterval(() => (now.value = Date.now()), 60_000);
onBeforeUnmount(() => clearInterval(clock));
// A list kept on the device from before tasks were listed has none.
const hasOverdueTask = (exploration: ExplorationListItem) =>
  chatHasOverdueTask(exploration.backgroundTasks ?? [], now.value, snoozedUntil);

const attentionOf = (exploration: ExplorationListItem) =>
  exploration.waitingRequests ? 'request' : exploration.hasUnread ? 'unread' : null;

async function removeFromList(explorationId: string, change: (id: string) => Promise<object>) {
  await change(explorationId);
  explorations.value =
    explorations.value?.filter((exploration) => exploration.id !== explorationId) ?? null;
}
</script>

<template>
  <main class="page">
    <div class="heading">
      <template v-if="archived">
        <RouterLink to="/" class="icon-button" aria-label="Chats" title="Chats">
          <MediaIcon name="home" />
        </RouterLink>
        <h1>Archived</h1>
      </template>
      <RouterLink v-else to="/archived" class="view-link">Archived</RouterLink>
      <ThemeSwitch v-if="!sidebar" />
    </div>
    <NewExploration v-if="!archived" />
    <p v-if="failed" class="muted">Could not load chats.</p>
    <p v-else-if="explorations?.length === 0" class="muted">
      <template v-if="archived">Nothing archived.</template>
      <template v-else>
        No chats yet. Start one above, or run <code>/explore-chat</code> in Claude Code.
      </template>
    </p>
    <ul v-else-if="explorations" class="explorations">
      <li
        v-for="exploration in explorations"
        :key="exploration.id"
        class="exploration"
        :class="{ current: exploration.id === currentExplorationId }"
      >
        <AttentionDot
          v-if="attentionOf(exploration)"
          :attention="attentionOf(exploration)!"
          class="dot"
        />
        <RouterLink :to="chatHomePath(exploration)" class="open">
          <span class="title">{{ exploration.title || 'Untitled chat' }}</span>
          <span v-if="exploration.summary" class="summary">{{ exploration.summary }}</span>
          <span v-if="hasOverdueTask(exploration)" class="task-mark">{{ overdueTaskMark }}</span>
          <span class="meta muted">
            {{ exploration.forkCount }} fork{{ exploration.forkCount === 1 ? '' : 's' }} ·
            {{ relativeTime(exploration.updatedAt) }} · <code>{{ exploration.id }}</code>
          </span>
        </RouterLink>
        <div class="actions">
          <ConfirmButton
            v-if="!archived"
            label="Archive"
            title="Archive"
            class="icon-button"
            @confirm="removeFromList(exploration.id, api.archive)"
          >
            <MediaIcon name="archive" /><span class="visually-hidden">Archive</span>
          </ConfirmButton>
          <template v-else>
            <ConfirmButton
              label="Restore"
              :disabled="offline"
              @confirm="removeFromList(exploration.id, api.unarchive)"
            />
            <ConfirmButton
              label="Delete"
              danger
              @confirm="removeFromList(exploration.id, api.deleteExploration)"
            />
          </template>
        </div>
      </li>
    </ul>
  </main>
</template>

<style scoped>
.heading {
  display: flex;
  align-items: center;
  gap: 1rem;
  padding: 0.6rem 0;
}

.heading h1 {
  flex: 1;
  margin: 0;
  font-size: 1.1rem;
}

.view-link {
  margin-right: auto;
  font-size: 0.9rem;
}

@media (pointer: coarse) {
  .view-link {
    display: inline-flex;
    align-items: center;
    min-height: 2.5rem;
    padding: 0 0.4rem 0 0;
    font-size: 1rem;
  }
}

.explorations {
  list-style: none;
  padding: 0;
  display: grid;
  gap: 0.5rem;
}

.exploration {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 1rem;
  padding: 0.8rem 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.exploration:hover {
  border-color: var(--accent);
}

.exploration.current {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.dot {
  position: absolute;
  top: 0.5rem;
  right: 0.5rem;
}

.open {
  flex: 1 1 18rem;
  display: grid;
  gap: 0.15rem;
  color: inherit;
  text-decoration: none;
}

.title {
  font-weight: 600;
}

.meta {
  font-size: 0.8rem;
}

.task-mark {
  font-size: 0.8rem;
  color: var(--warning);
}

.actions {
  display: flex;
  align-self: flex-end;
  align-items: center;
  gap: 0.4rem;
  margin-left: auto;
}
</style>
