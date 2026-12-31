<script setup lang="ts">
import type { FactoryRunSummary } from '@shared/factory';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '../api';
import { formatDateTime } from '../lib/date-time';
import { formatDuration, runFailed, stopReasonText } from '../lib/factory-run';
import { onFactoryEvent } from '../stores/factory-events';

// A fork's factory runs, newest first, each a link to its own view. A run's state changes come
// live, and the list loads again whenever the chat's live connection comes back.
const props = defineProps<{ forkId: string; connected: boolean }>();
const emit = defineEmits<{ open: [runId: string] }>();

const runs = ref<FactoryRunSummary[] | null>(null);
const failedToLoad = ref(false);

async function load() {
  try {
    runs.value = await api.factoryRuns(props.forkId);
    failedToLoad.value = false;
  } catch {
    failedToLoad.value = runs.value === null;
  }
}
onMounted(load);
watch(
  () => props.connected,
  (connected) => connected && void load(),
);

const stopListening = onFactoryEvent((event) => {
  if (event.type !== 'factory-run.updated' || event.run.forkId !== props.forkId || !runs.value) {
    return;
  }
  const others = runs.value.filter((run) => run.id !== event.run.id);
  runs.value = [event.run, ...others].sort((first, second) => second.createdAt - first.createdAt);
});
onBeforeUnmount(stopListening);

const now = ref(Date.now());
const clock = setInterval(() => (now.value = Date.now()), 1000);
onBeforeUnmount(() => clearInterval(clock));

const stateText: Record<FactoryRunSummary['state'], string> = {
  building: 'Building',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
  done: 'Done',
  stopped: 'Stopped',
};

const items = computed(() =>
  (runs.value ?? []).map((run) => ({
    run,
    failed: runFailed(run),
    state: `${stateText[run.state]}${run.active && run.round > 0 ? `, round ${run.round}` : ''}`,
    reason: run.stopReason ? stopReasonText[run.stopReason] : null,
    time: run.endedAt
      ? `${formatDateTime(run.createdAt)} · took ${formatDuration(run.endedAt - run.createdAt)}`
      : `${formatDateTime(run.createdAt)} · running for ${formatDuration(now.value - run.createdAt)}`,
  })),
);
</script>

<template>
  <section class="factory-runs" aria-label="Factory runs">
    <h2 class="heading">Factory runs</h2>
    <p v-if="failedToLoad" class="muted">Could not load the factory runs.</p>
    <p v-else-if="runs === null" class="muted">Loading…</p>
    <p v-else-if="runs.length === 0" class="muted">This fork has no factory run yet.</p>
    <ol v-else class="runs">
      <li v-for="item in items" :key="item.run.id">
        <button
          type="button"
          class="run"
          :class="{
            failed: item.failed,
            cancelled: item.run.stopReason === 'cancelled',
            active: item.run.active,
            done: item.run.state === 'done',
          }"
          @click="emit('open', item.run.id)"
        >
          <span class="title">{{ item.run.title }}</span>
          <span class="state">
            <span v-if="item.run.active" class="pulse" aria-hidden="true" />
            {{ item.state }}<template v-if="item.reason"> · {{ item.reason }}</template>
            <template v-if="item.run.round > 0 && !item.run.active">
              · {{ item.run.round }} review round{{ item.run.round === 1 ? '' : 's' }}
            </template>
          </span>
          <span class="time">{{ item.time }}</span>
        </button>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.factory-runs {
  padding: 1rem 0;
}

.heading {
  margin: 0 0 0.75rem;
  font-size: 1rem;
}

.runs {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.run {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  width: 100%;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--border);
  border-left-width: 3px;
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  text-align: left;
  font: inherit;
}

.run:hover {
  border-color: var(--accent);
}

.title {
  overflow-wrap: anywhere;
  font-weight: 600;
}

.state {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.85rem;
}

.time {
  font-size: 0.75rem;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.run.active {
  border-left-color: var(--accent);
}

.run.active .state {
  color: var(--accent);
}

.run.done {
  border-left-color: var(--success, var(--accent));
}

.run.failed {
  border-left-color: var(--danger);
}

.run.failed .state {
  color: var(--danger);
}

.run.cancelled .state {
  color: var(--text-muted);
}

.pulse {
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 50%;
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  50% {
    opacity: 0.25;
  }
}
</style>
