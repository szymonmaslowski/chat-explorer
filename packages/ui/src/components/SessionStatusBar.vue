<script setup lang="ts">
import type { RunStatus, SessionStatus } from '@shared/types';
import { computed } from 'vue';

// The terminal session's state, or, on a fork the runner answers, that fork's own.
const props = defineProps<{
  status: SessionStatus;
  connected: boolean;
  explorationId: string;
  // `factoryDetail`: where the fork's factory run is, as "Reviewer, round 2", while one is active.
  run?: { status: RunStatus; awaitingAnswer: boolean; factoryDetail?: string | null };
  // Only the dot, as on a fork's box: the state is then its accessible name.
  labelHidden?: boolean;
}>();

type RunState = RunStatus | 'waiting';
const runLabels: Record<RunState, string> = {
  idle: 'done',
  waiting: 'waiting',
  working: 'working',
  building: 'building',
  waiting_limit: 'waiting for the limit',
  waiting_memory: 'waiting for memory',
  failed: 'failed',
};
const runExplanations: Record<RunState, string> = {
  idle: 'Claude has answered in this fork',
  waiting: 'This fork waits for Claude to start',
  working: 'Claude is answering in this fork',
  building: "This fork's factory run is building and reviewing its task",
  waiting_limit: 'Claude waits for the usage limit in this fork',
  waiting_memory: 'This coding fork waits for Docker memory another one is using',
  failed: 'Claude could not answer in this fork',
};
const runState = computed<RunState | null>(() => {
  if (!props.run) return null;
  return props.run.status === 'idle' && props.run.awaitingAnswer ? 'waiting' : props.run.status;
});

const explanations: Record<SessionStatus, string> = {
  listening: 'Claude is listening',
  working: 'Claude is answering',
  paused: 'A session is attached, but Claude is not listening',
  detached: 'No session attached; one starts when you submit',
};

// Only the short state: the changes waiting to send show in the banner above the page, and a
// paused terminal with messages queued gets a box above the reply box.
const factoryDetail = computed(() => props.run?.factoryDetail ?? null);
const label = computed(() => {
  if (!props.connected) return 'reconnecting…';
  if (!runState.value) return props.status;
  // Building, or working while the factory runs: where the run is, on a touch screen too.
  const shown = runLabels[runState.value];
  return factoryDetail.value ? `${shown} · ${factoryDetail.value}` : shown;
});
const title = computed(() => {
  if (props.connected && runState.value) {
    const explanation = runExplanations[runState.value];
    return factoryDetail.value
      ? `${explanation}; its factory run: ${factoryDetail.value}`
      : explanation;
  }
  const explanation = props.connected ? explanations[props.status] : 'Reconnecting to the daemon';
  const command = `run /explore-chat ${props.explorationId} in Claude Code`;
  return props.status === 'listening' || props.status === 'working'
    ? explanation
    : `${explanation}. Or ${command}.`;
});
</script>

<template>
  <div
    class="status"
    :class="connected ? (runState ?? status) : 'offline'"
    :title="title"
    :role="labelHidden ? 'img' : undefined"
    :aria-label="labelHidden ? `Status: ${label}` : undefined"
  >
    <span class="dot" />
    <span v-if="!labelHidden" class="label">{{ label }}</span>
  </div>
</template>

<style scoped>
.status {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

/* The bar keeps one line on a phone, so a long state is cut short; the title holds it all. */
.label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dot {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: var(--text-muted);
}

.listening .dot,
.idle .dot {
  background: var(--success);
}

.waiting_limit .dot,
.waiting_memory .dot {
  background: var(--warning);
}

.working .dot,
.waiting .dot {
  background: var(--warning);
  animation: pulse 1.2s ease-in-out infinite;
}

/* Its own colour: the factory works on the fork, not the fork's agent. */
.building .dot {
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

.offline .dot,
.failed .dot {
  background: var(--danger);
}

@keyframes pulse {
  50% {
    opacity: 0.3;
  }
}
</style>
