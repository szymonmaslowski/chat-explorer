<script setup lang="ts">
import type { ForkRun } from '@shared/types';
import { computed, ref, watch } from 'vue';
import { api } from '../api';
import { notOffline, offline } from '../lib/online';

// What Claude is doing in this fork, from the runner: working, waiting for the usage limit or for
// memory, or failed with a way to try again.
const props = defineProps<{
  forkId: string;
  run: ForkRun | null;
  awaitingAnswer: boolean;
  // The runner is set up but offline, and this fork, not the main one, waits for it.
  waitsForRunner?: boolean;
  coding?: boolean;
  terminalAttached?: boolean;
}>();

const busy = ref(false);
// Until the terminal session claims the fork, which shows as its run. Once the session goes, or the
// fork stops waiting for the runner, this tab no longer knows, so it shows the daemon's state again.
const handed = ref(false);
watch(
  () => [props.forkId, props.waitsForRunner, props.terminalAttached],
  () => (handed.value = false),
);
const handOverTitle = computed(() => {
  if (offline.value) return notOffline;
  return props.terminalAttached ? undefined : 'No terminal session is attached to this chat.';
});
const until = computed(() => {
  const detail = props.run?.statusDetail;
  if (!detail) return '';
  const time = new Date(detail);
  return Number.isNaN(time.getTime())
    ? ''
    : ` until ${time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
});

async function act(action: (forkId: string) => Promise<unknown>) {
  busy.value = true;
  try {
    await action(props.forkId);
  } finally {
    busy.value = false;
  }
}

async function handToTerminal() {
  await act(api.handForkToTerminal);
  handed.value = true;
}
</script>

<template>
  <div v-if="run?.status === 'failed'" class="run-failed" role="alert">
    <p class="run-failed-heading">
      Claude could not answer.
      <button
        type="button"
        :disabled="busy || offline"
        :title="offline ? notOffline : undefined"
        @click="act(api.retryFork)"
      >
        Retry
      </button>
    </p>
    <pre v-if="run.statusDetail"><code>{{ run.statusDetail }}</code></pre>
  </div>
  <p v-else-if="waitsForRunner && coding" class="run-status muted">
    The runner is offline, and this coding fork needs it to run its container. Restart the daemon if
    the runner doesn't come back.
  </p>
  <p v-else-if="waitsForRunner && handed" class="run-status muted">
    Handed to the terminal: Claude answers there at its next check.
  </p>
  <p v-else-if="waitsForRunner" class="run-status muted">
    The runner is offline, so this fork waits for it.
    <button
      type="button"
      :disabled="busy || offline || !terminalAttached"
      :title="handOverTitle"
      @click="handToTerminal"
    >
      Answer in the terminal
    </button>
  </p>
  <p v-else-if="run?.status === 'waiting_limit'" class="run-status muted">
    Waiting for the usage limit{{ until }}.
  </p>
  <p v-else-if="run?.status === 'waiting_memory'" class="run-status muted">
    Waiting for memory: {{ run.statusDetail }} It starts once Docker has room.
    <button
      type="button"
      :disabled="busy || offline"
      :title="offline ? notOffline : undefined"
      @click="act(api.stopFork)"
    >
      Stop
    </button>
  </p>
  <p v-else-if="run?.status === 'working' && run.heldByTerminal" class="run-status muted">
    Claude is working in the terminal…
  </p>
  <p v-else-if="run?.status === 'working'" class="run-status muted">
    Claude is working…
    <button
      type="button"
      :disabled="busy || offline"
      :title="offline ? notOffline : undefined"
      @click="act(api.stopFork)"
    >
      Stop
    </button>
  </p>
  <p v-else-if="awaitingAnswer" class="run-status muted">Claude is answering…</p>
</template>

<style scoped>
.run-status {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.run-failed {
  margin: 0.75rem 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius);
}

.run-failed-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  margin: 0;
  color: var(--danger);
}

/* The details are an engine's error output, such as a crash report, so they keep their lines and
   scroll sideways inside the box. */
.run-failed pre {
  margin: 0.6rem 0 0;
}
</style>
