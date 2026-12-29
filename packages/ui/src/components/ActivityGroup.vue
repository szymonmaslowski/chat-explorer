<script setup lang="ts">
import type { Activity, ActivitySummary } from '@shared/types';
import { computed, onBeforeUnmount, ref, watch } from 'vue';

// What Claude did during one attempt at a turn: open while it works, one line once it answered,
// greyed when the attempt died and was retried. Its steps load when it opens.
const props = defineProps<{
  summary: ActivitySummary;
  activities: Activity[];
  working: boolean;
  // The fork answered after the newest step: no step of the turn is running, though the turn may
  // still be open, as while the daemon asks for the fork's Brief.
  answered?: boolean;
  // When this device got the newest step as the daemon sent it, if it did.
  newestArrivedAt?: number;
}>();
const emit = defineEmits<{ load: [] }>();

const interrupted = computed(() => props.summary.interrupted);
const open = ref(props.working);
watch(
  () => props.working,
  (working) => (open.value = working),
);
watch(
  open,
  (isOpen) => {
    if (isOpen && props.activities.length < props.summary.count) emit('load');
  },
  { immediate: true },
);

const steps = computed(() => {
  const count = props.summary.count;
  return `${count} step${count === 1 ? '' : 's'}`;
});

const formatSeconds = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
};

const duration = computed(() => {
  const seconds = Math.round((props.summary.lastAt - props.summary.firstAt) / 1000);
  return seconds < 1 ? '' : ` for ${formatSeconds(seconds)}`;
});

// A step that takes minutes, such as a command that polls, sends nothing while it runs, so an open
// turn shows its newest step and how long ago it started, ticking, to tell it from a stuck one.
// The runner reports when a step starts, never when it ends, hence "started … ago": the model may
// be thinking or writing after it.
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | undefined;
watch(
  () => props.working && !props.answered,
  (ticking) => {
    clearInterval(clock);
    clock = undefined;
    if (!ticking) return;
    now.value = Date.now();
    clock = setInterval(() => (now.value = Date.now()), 1000);
  },
  { immediate: true },
);
onBeforeUnmount(() => clearInterval(clock));
// A step seen arriving is timed by this device's clock, as the ticks are, so a device whose clock
// differs from the daemon's still counts right. A step already running when the page loaded, or
// learnt late, as after the device slept, is timed from the daemon's, so it keeps its real age.
const liveStepWithinMs = 30_000;
const stepStartedAt = computed(() => {
  const { newestArrivedAt } = props;
  const { lastAt } = props.summary;
  return newestArrivedAt !== undefined && Math.abs(newestArrivedAt - lastAt) < liveStepWithinMs
    ? newestArrivedAt
    : lastAt;
});

const currentStep = computed(() => {
  if (!props.working || props.answered || props.summary.count === 0) return null;
  const newest = props.activities.at(-1);
  const loaded = newest?.createdAt === props.summary.lastAt ? newest : null;
  const seconds = Math.max(0, Math.floor((now.value - stepStartedAt.value) / 1000));
  return { loaded, text: loaded?.text ?? 'Newest step', started: formatSeconds(seconds) };
});
// With the steps open, the time goes on the newest of them; otherwise on a line of its own.
const timedStep = computed(() => (open.value ? (currentStep.value?.loaded ?? null) : null));

const label = computed(() => {
  if (props.working) return `Working · ${steps.value}`;
  if (interrupted.value) return `Interrupted, retried · ${steps.value}`;
  return `Worked${duration.value} · ${steps.value}`;
});
</script>

<template>
  <div class="activity-group" :class="{ interrupted, working }">
    <button type="button" class="summary" :aria-expanded="open" @click="open = !open">
      <span class="marker" aria-hidden="true">{{ open ? '▾' : '▸' }}</span>
      {{ label }}
    </button>
    <p v-if="currentStep && !timedStep" class="current-step" :title="currentStep.text">
      <span class="current-text">{{ currentStep.text }}</span>
      <span class="current-time">· started {{ currentStep.started }} ago</span>
    </p>
    <ol v-if="open" class="steps">
      <li
        v-for="activity in activities"
        :key="activity.id"
        :class="[activity.kind, { 'current-step': activity === timedStep }]"
      >
        <template v-if="currentStep && activity === timedStep">
          <span class="current-text">{{ activity.text }}</span>
          <span class="current-time"> · started {{ currentStep.started }} ago</span>
        </template>
        <template v-else>{{ activity.text }}</template>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.activity-group {
  margin: 0.5rem 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.activity-group.interrupted {
  opacity: 0.55;
}

.summary {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.5rem;
  border: none;
  background: none;
  color: inherit;
  font-size: inherit;
}

.working .summary::after {
  content: '';
  width: 0.4rem;
  height: 0.4rem;
  border-radius: 50%;
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  50% {
    opacity: 0.25;
  }
}

p.current-step {
  display: flex;
  gap: 0.3rem;
  margin: 0.1rem 0 0;
  padding-left: 1.6rem;
  color: var(--text);
}

li.current-step {
  color: var(--text);
}

p.current-step .current-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-time {
  flex: none;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}

.steps {
  margin: 0.2rem 0 0;
  padding-left: 1.6rem;
}

.steps li {
  margin: 0.15rem 0;
  overflow-wrap: anywhere;
}

.steps li.text {
  white-space: pre-wrap;
  font-style: italic;
}
</style>
