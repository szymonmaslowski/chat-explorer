<script setup lang="ts">
import type { BackgroundTask } from '@shared/types';
import { computed, onBeforeUnmount, ref } from 'vue';
import { api } from '../api';
import { snooze, snoozedUntil } from '../lib/background-task-snoozes';
import {
  askAboutBackgroundTask,
  backgroundTaskSnoozeMs,
  backgroundTasksShown,
  stopBackgroundTaskNote,
} from '../lib/background-tasks';
import { notOffline, offline } from '../lib/online';
import { replyDrafts } from '../stores/reply-drafts';

// The commands the fork's engine runs in the background, and a warning once one has run long.
const props = defineProps<{ forkId: string; tasks: readonly BackgroundTask[] }>();

const now = ref(Date.now());
const clock = setInterval(() => (now.value = Date.now()), 30_000);
onBeforeUnmount(() => clearInterval(clock));

const shown = computed(() =>
  backgroundTasksShown(props.tasks, now.value, snoozedUntil(props.forkId)),
);
const busy = ref(false);

const askClaude = () => replyDrafts.restore(props.forkId, askAboutBackgroundTask);
const snoozeWarning = () => snooze(props.forkId, Date.now() + backgroundTaskSnoozeMs);

async function stop() {
  busy.value = true;
  try {
    await api.stopFork(props.forkId);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="shown" class="background-tasks">
    <details v-if="shown.tasks.length > 1" class="task-list">
      <summary class="muted">{{ shown.label }}</summary>
      <ul>
        <li v-for="task in shown.tasks" :key="task.id">
          <code>{{ task.command }}</code> {{ task.ranFor }}
        </li>
      </ul>
    </details>
    <p v-else class="task-line muted">{{ shown.label }}</p>
    <div v-if="shown.warning" class="task-warning" role="status">
      <p>{{ shown.warning }}</p>
      <div class="task-actions">
        <button type="button" @click="askClaude">Ask Claude</button>
        <button
          type="button"
          :disabled="busy || offline"
          :title="offline ? notOffline : stopBackgroundTaskNote"
          @click="stop"
        >
          Stop
        </button>
        <button type="button" @click="snoozeWarning">Snooze for an hour</button>
      </div>
      <p class="muted">Stop: {{ stopBackgroundTaskNote }}.</p>
    </div>
  </div>
</template>

<style scoped>
.background-tasks {
  margin: 0.5rem 0;
  font-size: 0.85rem;
}

.task-line,
.task-list summary {
  margin: 0;
}

.task-list ul {
  margin: 0.3rem 0 0;
  padding-left: 1.2rem;
}

.task-warning {
  margin-top: 0.5rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--warning);
  border-radius: var(--radius);
}

.task-warning p {
  margin: 0 0 0.4rem;
}

.task-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.4rem;
}
</style>
