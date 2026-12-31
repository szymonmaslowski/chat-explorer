<script setup lang="ts">
import type { TranscriptEntry } from '@shared/factory';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { api } from '../api';
import { transcriptSteps } from '../lib/factory-run';
import { onFactoryEvent } from '../stores/factory-events';

// What a phase did, shown as the conversation shows a turn's steps: one line while folded, open
// while the phase runs, and each step opens to the result that came back for it. Its entries load
// when it opens; those that arrive live are added as they come. Live events are lost while the
// chat's connection is down, so it reads on from where it read when the connection comes back, when
// the phase ends, and when it opens again.
const props = defineProps<{
  phaseId: string;
  running: boolean;
  truncated: boolean;
  backfilled: boolean;
  connected: boolean;
}>();
const emit = defineEmits<{ grew: [] }>();

const entries = ref(new Map<number, TranscriptEntry>());
const loaded = ref(false);
const failed = ref(false);
const open = ref(props.running);
watch(
  () => props.running,
  (running) => !running && (open.value = false),
);

// The newest entry read in order from the daemon: those after it may be missing, as live events
// don't say whether any came before them unseen.
let readUpTo = 0;
let reading: Promise<void> | null = null;

function readOn() {
  reading ??= (async () => {
    try {
      for (;;) {
        const page = await api.factoryTranscript(props.phaseId, readUpTo);
        for (const entry of page.entries) entries.value.set(entry.id, entry);
        readUpTo = page.entries.at(-1)?.id ?? readUpTo;
        if (page.nextAfter === null) break;
      }
      loaded.value = true;
      failed.value = false;
    } catch {
      failed.value = true;
    } finally {
      reading = null;
    }
  })();
  return reading;
}
watch(open, (isOpen) => isOpen && void readOn(), { immediate: true });
watch(
  () => props.connected,
  (connected) => connected && loaded.value && void readOn().then(() => emit('grew')),
);
watch(
  () => props.running,
  (running) => !running && loaded.value && void readOn(),
);

const stopListening = onFactoryEvent((event) => {
  if (event.type !== 'factory-transcript.added' || event.phaseId !== props.phaseId) return;
  for (const entry of event.entries) entries.value.set(entry.id, entry);
  emit('grew');
});
onBeforeUnmount(stopListening);

const steps = computed(() =>
  transcriptSteps([...entries.value.values()].sort((first, second) => first.id - second.id)),
);
const label = computed(() => {
  const count = steps.value.filter((step) => step.kind === 'step').length;
  const what = props.backfilled ? 'Transcript, rebuilt from the session file' : 'Transcript';
  if (!loaded.value) return props.running ? `${what} · working` : what;
  return `${what} · ${count} step${count === 1 ? '' : 's'}`;
});

const openSteps = ref(new Set<number>());
const toggleStep = (id: number) => {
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
  <div class="factory-transcript" :class="{ running }">
    <button type="button" class="summary" :aria-expanded="open" @click="open = !open">
      <span class="marker" aria-hidden="true">{{ open ? '▾' : '▸' }}</span>
      {{ label }}
    </button>
    <template v-if="open">
      <p v-if="failed" class="muted">Could not load the transcript.</p>
      <p v-else-if="!loaded && steps.length === 0" class="muted">Loading…</p>
      <p v-else-if="steps.length === 0" class="muted">No step yet.</p>
      <ol v-else class="steps">
        <li v-for="step in steps" :key="step.id" :class="step.kind">
          <template v-if="step.kind === 'text' || step.kind === 'resumed'">{{
            step.text
          }}</template>
          <template v-else>
            <button
              type="button"
              class="step-toggle"
              :aria-expanded="openSteps.has(step.id)"
              :disabled="!step.result"
              @click="toggleStep(step.id)"
            >
              <span class="marker" aria-hidden="true">{{
                step.result ? (openSteps.has(step.id) ? '▾' : '▸') : '·'
              }}</span>
              {{ step.summary }}
            </button>
            <pre
              v-if="step.result && openSteps.has(step.id)"
              class="result">{{ resultParts(step.result.text).start }}<span
              v-if="resultParts(step.result.text).mark"
              class="left-out"
            >{{ resultParts(step.result.text).mark }}</span>{{ resultParts(step.result.text).end }}</pre>
          </template>
        </li>
      </ol>
      <p v-if="truncated" class="muted cap">
        The transcript reached its cap; later steps weren't kept.
      </p>
    </template>
  </div>
</template>

<style scoped>
.factory-transcript {
  margin: 0.5rem 0;
  font-size: 0.8rem;
  color: var(--text-muted);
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

.step-toggle:disabled {
  cursor: default;
  opacity: 1;
}

.running .summary::after {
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

.steps {
  margin: 0.2rem 0 0;
  padding-left: 1.1rem;
  list-style: none;
}

.steps li {
  margin: 0.15rem 0;
  overflow-wrap: anywhere;
}

.steps li.text {
  padding-left: 0.5rem;
  white-space: pre-wrap;
  font-style: italic;
}

/* Where the phase went on after its container stopped: a line across the steps. */
.steps li.resumed {
  margin: 0.4rem 0;
  padding: 0.2rem 0.5rem;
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

.cap {
  margin: 0.25rem 0 0 1.6rem;
}
</style>
