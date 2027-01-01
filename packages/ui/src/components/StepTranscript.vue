<script setup lang="ts">
import type { ActivitySummary, Step } from '@shared/types';
import { computed, onBeforeUnmount, ref, watch } from 'vue';

// What an agent did, step by step: a turn's attempt in the conversation, or a factory phase. Open
// while it works, one line once it answered, greyed when the attempt died and was retried. Its steps
// load when it opens, and a tool call opens to the result that came back for it.
const props = defineProps<{
  steps: Step[];
  working: boolean;
  // What the page knows of all the steps, loaded or not, as a turn's summary tells it. Without it,
  // the steps loaded are all there is, and each opening asks for them again.
  summary?: Pick<ActivitySummary, 'count' | 'interrupted' | 'firstAt' | 'lastAt'>;
  // The agent answered after the newest step: no step of the turn is running, though the turn may
  // still be open, as while the daemon asks for the fork's Brief.
  answered?: boolean;
  // When this device got the newest step as the daemon sent it, if it did.
  newestArrivedAt?: number;
  // The steps are numbered, as the conversation shows a turn's.
  numbered?: boolean;
}>();
const emit = defineEmits<{ load: [] }>();
defineSlots<{
  // What the open steps say of their loading, before them.
  status?: () => unknown;
  // What the open steps say of themselves, after them.
  after?: () => unknown;
}>();

const interrupted = computed(() => props.summary?.interrupted ?? false);
const open = ref(props.working);
watch(
  () => props.working,
  (working) => (open.value = working),
);
watch(
  open,
  (isOpen) => {
    if (isOpen && (!props.summary || props.steps.length < props.summary.count)) emit('load');
  },
  { immediate: true },
);

const stepCount = computed(() => {
  const count = props.summary?.count ?? props.steps.length;
  return `${count} step${count === 1 ? '' : 's'}`;
});

const formatSeconds = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
};

const duration = computed(() => {
  if (!props.summary) return '';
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
const stepStartedAt = (lastAt: number) => {
  const { newestArrivedAt } = props;
  return newestArrivedAt !== undefined && Math.abs(newestArrivedAt - lastAt) < liveStepWithinMs
    ? newestArrivedAt
    : lastAt;
};

// Only a turn's summary says when its newest step started, loaded or not.
const currentStep = computed(() => {
  const { summary } = props;
  if (!props.working || props.answered || !summary || summary.count === 0) return null;
  const newest = props.steps.at(-1);
  const loaded = newest?.createdAt === summary.lastAt ? newest : null;
  const seconds = Math.max(0, Math.floor((now.value - stepStartedAt(summary.lastAt)) / 1000));
  return { loaded, text: loaded?.text ?? 'Newest step', started: formatSeconds(seconds) };
});
// With the steps open, the time goes on the newest of them; otherwise on a line of its own.
const timedStep = computed(() => (open.value ? (currentStep.value?.loaded ?? null) : null));

const shownLabel = computed(() => {
  if (props.working) return `Working · ${stepCount.value}`;
  if (interrupted.value) return `Interrupted, retried · ${stepCount.value}`;
  return `Worked${duration.value} · ${stepCount.value}`;
});

const openSteps = ref(new Set<string>());
const toggleStep = (id: string) => {
  const next = new Set(openSteps.value);
  if (!next.delete(id)) next.add(id);
  openSteps.value = next;
};

// A result cut to its start and end keeps the mark of what was left out between, shown apart.
const leftOutMark = /\n\n(\[… \d+ characters left out …\])\n\n/;
const resultParts = (text: string) => {
  const match = leftOutMark.exec(text);
  return match
    ? {
        start: text.slice(0, match.index),
        mark: match[1]!,
        end: text.slice(match.index + match[0].length),
      }
    : { start: text, mark: null, end: '' };
};
</script>

<template>
  <div class="step-transcript" :class="{ interrupted, working }">
    <button type="button" class="summary" :aria-expanded="open" @click="open = !open">
      <span class="marker" aria-hidden="true">{{ open ? '▾' : '▸' }}</span>
      {{ shownLabel }}
    </button>
    <p v-if="currentStep && !timedStep" class="current-step" :title="currentStep.text">
      <span class="current-text">{{ currentStep.text }}</span>
      <span class="current-time">· started {{ currentStep.started }} ago</span>
    </p>
    <template v-if="open">
      <slot name="status" />
      <ol v-if="steps.length > 0" class="steps" :class="{ numbered }">
        <li
          v-for="step in steps"
          :key="step.id"
          :class="[step.kind, { 'current-step': step === timedStep }]"
        >
          <button
            v-if="step.result !== null"
            type="button"
            class="step-toggle"
            :aria-expanded="openSteps.has(step.id)"
            @click="toggleStep(step.id)"
          >
            <span :class="['step-text', { 'current-text': step === timedStep }]">{{
              step.text
            }}</span>
          </button>
          <span v-else :class="['step-text', { 'current-text': step === timedStep }]">{{
            step.text
          }}</span>
          <span v-if="currentStep && step === timedStep" class="current-time">
            · started {{ currentStep.started }} ago</span
          >
          <pre
            v-if="step.result !== null && openSteps.has(step.id)"
            class="result">{{ resultParts(step.result).start }}<span
            v-if="resultParts(step.result).mark"
            class="left-out"
          >{{ resultParts(step.result).mark }}</span>{{ resultParts(step.result).end }}</pre>
        </li>
      </ol>
      <slot name="after" />
    </template>
  </div>
</template>

<style scoped>
.step-transcript {
  margin: 0.5rem 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.step-transcript.interrupted {
  opacity: 0.55;
}

.summary,
.step-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.5rem;
  border: none;
  background: none;
  color: inherit;
  font-size: inherit;
  text-align: left;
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
  padding-left: 1.1rem;
  list-style: none;
}

.steps li {
  margin: 0.15rem 0;
  overflow-wrap: anywhere;
}

/* A step that opens to its result says so by the pointer and a background under it, as a row of a
   list does; with no marker, it lines up with the steps that don't open. */
.step-toggle {
  border-radius: var(--radius);
  cursor: pointer;
}

.step-toggle:hover,
.step-toggle:focus-visible {
  background: var(--surface-muted);
}

.steps.numbered {
  padding-left: 1.6rem;
  list-style: decimal;
}

.steps.numbered .step-toggle {
  margin-left: -0.5rem;
}

/* Unnumbered, every step that is a call or a note has a dot before it, opening or not. */
.steps:not(.numbered) li > .step-text {
  padding-left: 0.5rem;
}

.steps:not(.numbered) li.tool > .step-text::before,
.steps:not(.numbered) li.progress > .step-text::before,
.steps:not(.numbered) .step-toggle > .step-text::before {
  content: '·';
  margin-right: 0.35rem;
}

.steps li.text > .step-text {
  white-space: pre-wrap;
  font-style: italic;
}

/* Where a phase went on after its container stopped: a line across the steps. */
.steps li.resumed {
  margin: 0.4rem 0;
  padding: 0.2rem 0;
  border-top: 1px dashed var(--border);
  color: var(--text);
}

.result {
  max-height: 20rem;
  margin: 0.25rem 0 0.5rem 1.6rem;
  padding: 0.5rem;
  overflow: auto;
  border-radius: var(--radius);
  background: var(--surface-muted);
  color: var(--text);
  font-size: 0.75rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.left-out {
  display: block;
  margin: 0.5rem 0;
  color: var(--text-muted);
  font-style: italic;
}
</style>
