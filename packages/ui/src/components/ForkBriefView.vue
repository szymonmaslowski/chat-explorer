<script setup lang="ts">
import type { ForkBrief } from '@shared/brief';
import type { Fork, MessageHead } from '@shared/types';
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiError } from '../api';
import { formatDateTime } from '../lib/date-time';
import { notOffline, offline } from '../lib/online';
import { plural } from '../lib/plural';
import MediaIcon from './MediaIcon.vue';

// The fork's Brief, read-only. When the fork has moved on past it, a line says which message it
// covers and how far behind it is, with a way to ask the fork for a fresh one.
const props = defineProps<{
  fork: Fork;
  brief: ForkBrief | null;
  // The messages the fork shows, oldest first.
  path: MessageHead[];
  working: boolean;
}>();

const route = useRoute();

const covered = computed(() => {
  const id = props.brief?.coversMessageId;
  const index = id ? props.path.findIndex((message) => message.id === id) : -1;
  return index === -1
    ? null
    : { message: props.path[index]!, since: props.path.length - index - 1 };
});
const answered = computed(() =>
  props.path.some((message) => message.forkId === props.fork.id && message.role === 'assistant'),
);
// Behind, or missing once the fork has answered. A turn running now brings its own.
const outOfDate = computed(() => {
  if (props.working || props.fork.archivedAt !== null) return false;
  if (!props.brief) return answered.value;
  return covered.value === null || covered.value.since > 0;
});
const coveredLink = computed(() =>
  covered.value
    ? { path: route.path, query: { view: 'thread' }, hash: `#m-${covered.value.message.id}` }
    : null,
);
const coveredLabel = computed(() => {
  const message = covered.value?.message;
  if (!message) return '';
  const who = message.role === 'assistant' ? 'the answer' : 'your message';
  return `${who} of ${formatDateTime(message.createdAt)}`;
});

const asking = ref(false);
const asked = ref(false);
const askError = ref<string | null>(null);
// A new Brief, or the fork's next turn, answers the ask.
watch(
  () => [props.brief?.updatedAt, props.working] as const,
  () => {
    asked.value = false;
  },
);
async function askForBrief() {
  asking.value = true;
  askError.value = null;
  try {
    await api.askForBrief(props.fork.id);
    asked.value = true;
  } catch (error) {
    askError.value = error instanceof ApiError ? error.message : 'Could not ask the fork.';
  } finally {
    asking.value = false;
  }
}
</script>

<template>
  <section class="fork-brief" aria-label="Brief">
    <p v-if="fork.coding" class="coding">
      <MediaIcon name="code" />
      Coding fork
    </p>
    <p v-if="brief" class="brief-text">{{ brief.text }}</p>
    <p v-else class="muted">No brief yet.</p>

    <div v-if="outOfDate" class="out-of-date" role="status">
      <p v-if="brief && covered && coveredLink">
        Out of date: it covers the thread up to
        <RouterLink :to="coveredLink">{{ coveredLabel }}</RouterLink
        >, {{ plural(covered.since, 'message') }} ago.
      </p>
      <p v-else-if="brief">Out of date: the message it covers is no longer in this fork.</p>
      <p v-if="asked" class="muted">Asked the fork for a fresh Brief.</p>
      <button
        v-else
        type="button"
        :disabled="asking || offline"
        :title="offline ? notOffline : undefined"
        @click="askForBrief"
      >
        {{ brief ? 'Get a fresh Brief' : 'Write a Brief' }}
      </button>
      <p v-if="!asked" class="cost">
        This asks the fork's agent. A fork idle for a while starts its session again for it, which
        reads the whole conversation.
      </p>
      <p v-if="askError" class="error" role="alert">{{ askError }}</p>
    </div>
  </section>
</template>

<style scoped>
.fork-brief {
  padding: 1rem 0;
}

.brief-text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.55;
}

.coding {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin: 0 0 0.75rem;
  font-size: 0.8rem;
  color: var(--accent);
}

.coding :deep(.media-icon) {
  width: 0.9rem;
  height: 0.9rem;
}

.out-of-date {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.5rem;
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px dashed var(--border);
  font-size: 0.85rem;
  color: var(--text-muted);
}

.out-of-date p {
  margin: 0;
}

.cost {
  font-size: 0.75rem;
}

.error {
  color: var(--danger);
}
</style>
