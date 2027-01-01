<script setup lang="ts">
import type { ForkBrief } from '@shared/brief';
import { renderMarkdown } from '@shared/markdown';
import type { Fork, MessageHead } from '@shared/types';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError } from '../api';
import { formatDateTime, formatTimeAgo } from '../lib/date-time';
import { notOffline, offline } from '../lib/online';
import { plural } from '../lib/plural';
import { armChip, chipAt } from '../lib/reference-click';
import { referenceLookup } from '../lib/reference-lookup';
import { outbox } from '../stores/outbox';
import BriefInstructionsField from './BriefInstructionsField.vue';
import BriefTooLong from './BriefTooLong.vue';
import MediaIcon from './MediaIcon.vue';

// The fork's Brief, read-only. When the fork has moved on past it, a line says which message it
// covers and how far behind it is, with a way to ask the fork for a fresh one. Below it, the user's
// own rules for this fork's Brief.
const props = defineProps<{
  fork: Fork;
  brief: ForkBrief | null;
  // The messages the fork shows, oldest first.
  path: MessageHead[];
  working: boolean;
  // The newest reply to the Brief ask that was over the limit, which is never posted.
  tooLongBrief: { text: string; length: number } | null;
}>();

const route = useRoute();
const router = useRouter();

// Markdown, as messages and notes show it, with fork, message and note references as chips.
const html = computed(() =>
  props.brief
    ? renderMarkdown(
        props.brief.text,
        undefined,
        undefined,
        referenceLookup(props.fork.explorationId),
      )
    : '',
);
// A click on a chip opens it; a touch arms it, with its button under it, as anywhere else.
function onClick(event: MouseEvent) {
  const chip = chipAt(event);
  if (!chip) return;
  event.preventDefault();
  armChip(event, chip, router);
}

// Updates answer nothing, so a Brief that covers the reply before them still holds.
const covered = computed(() => {
  const id = props.brief?.coversMessageId;
  const index = id ? props.path.findIndex((message) => message.id === id) : -1;
  if (index === -1) return null;
  const since = props.path.slice(index + 1).filter((message) => message.kind !== 'update').length;
  return { message: props.path[index]!, since };
});
const answered = computed(() =>
  props.path.some(
    (message) =>
      message.forkId === props.fork.id && message.role === 'assistant' && message.kind !== 'update',
  ),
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

// On top of the chat's rules, which they win over where they differ. A new fork starts with none.
const saveBriefInstructions = (text: string) =>
  outbox.add({
    type: 'fork.brief-instructions',
    explorationId: props.fork.explorationId,
    forkId: props.fork.id,
    text,
  });

// When the text was written, apart from when a reply last confirmed it unchanged: how long ago, and
// how many messages came after the one it was written with.
const now = ref(Date.now());
const clock = setInterval(() => (now.value = Date.now()), 60_000);
onBeforeUnmount(() => clearInterval(clock));
const written = computed(() => {
  if (!props.brief) return null;
  const id = props.brief.writtenMessageId;
  const index = id ? props.path.findIndex((message) => message.id === id) : -1;
  return {
    at: formatDateTime(props.brief.writtenAt),
    ago: formatTimeAgo(props.brief.writtenAt, now.value),
    link: index === -1 ? null : { path: route.path, query: { view: 'thread' }, hash: `#m-${id}` },
    since: index === -1 ? null : props.path.length - index - 1,
  };
});
const confirmedLater = computed(() =>
  props.brief && props.brief.updatedAt !== props.brief.writtenAt
    ? formatDateTime(props.brief.updatedAt)
    : null,
);

const asking = ref(false);
const asked = ref(false);
const askError = ref<string | null>(null);
// A new Brief, the fork's next turn, or a reply too long to keep answers the ask. A quick ask can
// start and end between two updates of the page, so working may never be seen.
watch(
  () => [props.brief?.updatedAt, props.working, props.tooLongBrief?.text] as const,
  () => {
    asked.value = false;
  },
);
async function askForBrief() {
  asking.value = true;
  askError.value = null;
  const answer = () => [props.brief?.updatedAt, props.tooLongBrief?.text].join();
  const before = answer();
  try {
    await api.askForBrief(props.fork.id);
    // A quick ask may be answered before its request returns: then it is not still asked.
    asked.value = answer() === before;
  } catch (error) {
    askError.value = error instanceof ApiError ? error.message : 'Could not ask the fork.';
  } finally {
    asking.value = false;
  }
}
</script>

<template>
  <section class="fork-brief" aria-label="Brief">
    <div v-if="written" class="written">
      <p>
        Written
        <RouterLink v-if="written.link" :to="written.link">{{ written.at }}</RouterLink>
        <template v-else>{{ written.at }}</template>
        · {{ written.ago }}
        <template v-if="written.since !== null">
          · {{ plural(written.since, 'message') }} since</template
        >
      </p>
      <p v-if="confirmedLater" class="confirmed">Last confirmed unchanged {{ confirmedLater }}</p>
    </div>
    <p v-if="fork.coding" class="coding">
      <MediaIcon name="code" />
      Coding fork
    </p>
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div v-if="brief" class="brief-text" @click="onClick" v-html="html" />
    <p v-else class="muted">No brief yet.</p>
    <BriefTooLong
      v-if="tooLongBrief"
      :text="tooLongBrief.text"
      :length="tooLongBrief.length"
      :exploration-id="fork.explorationId"
    />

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

    <details
      v-if="fork.archivedAt === null"
      class="fork-rules"
      :open="fork.briefInstructions !== ''"
    >
      <summary>Brief instructions for this fork</summary>
      <BriefInstructionsField
        :saved="fork.briefInstructions"
        :subject="`brief-instructions ${fork.id}`"
        label="Rules for this fork's Brief"
        placeholder="Optional: how this fork should write its Brief"
        @save="saveBriefInstructions"
      >
        On top of the chat's Brief instructions, set in
        <RouterLink :to="`/e/${fork.explorationId}/f/${fork.id}/settings`">Chat settings</RouterLink
        >; these win where they differ. A fork started from this one doesn't get them.
      </BriefInstructionsField>
    </details>
  </section>
</template>

<style scoped>
.fork-brief {
  padding: 1rem 0;
}

.brief-text {
  overflow-wrap: anywhere;
  line-height: 1.55;
}

.brief-text > :deep(:first-child) {
  margin-top: 0;
}

.brief-text > :deep(:last-child) {
  margin-bottom: 0;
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

/* A header that stays at the top while a long Brief scrolls under it. */
.written {
  position: sticky;
  top: 0;
  z-index: 1;
  margin: -1rem 0 0.75rem;
  padding: 0.6rem 0 0.5rem;
  border-bottom: 1px solid var(--border);
  background: var(--background);
  font-size: 0.85rem;
  color: var(--text-muted);
}

.written p {
  margin: 0;
}

.written .confirmed {
  margin-top: 0.15rem;
  font-size: 0.75rem;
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

.fork-rules {
  margin-top: 1.25rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
  font-size: 0.9rem;
}

.fork-rules summary {
  cursor: pointer;
  color: var(--text-muted);
}

.fork-rules[open] summary {
  margin-bottom: 0.5rem;
}
</style>
