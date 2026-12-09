<script setup lang="ts">
import type { Fork } from '@shared/types';
import { computed } from 'vue';
import { forkTitle } from '../lib/conversation';
import AttentionDot from './AttentionDot.vue';
import MediaIcon from './MediaIcon.vue';

// What a glance at the fork's name should tell: its bookmarks, an answer not read yet, and that it
// is archived, by itself or with a fork above it.
const props = defineProps<{
  explorationId: string;
  fork: Fork;
  bookmarkCount: number;
  unread: boolean;
  archivedBy: Fork | null;
}>();

const bookmarksLabel = computed(
  () => `${props.bookmarkCount} bookmark${props.bookmarkCount === 1 ? '' : 's'}`,
);
const archivedLabel = computed(() => {
  if (!props.archivedBy) return '';
  return props.archivedBy.id === props.fork.id
    ? 'Archived'
    : `Archived with ${forkTitle(props.archivedBy)}`;
});
</script>

<template>
  <span v-if="bookmarkCount > 0 || unread || archivedBy" class="fork-title-icons">
    <span
      v-if="bookmarkCount > 0"
      class="bookmarks"
      role="img"
      :aria-label="bookmarksLabel"
      :title="bookmarksLabel"
    >
      <svg viewBox="0 0 20 24" aria-hidden="true">
        <path d="M3 1h14a1 1 0 0 1 1 1v21l-8-5-8 5V2a1 1 0 0 1 1-1z" />
        <text x="10" y="11">{{ bookmarkCount > 99 ? '99+' : bookmarkCount }}</text>
      </svg>
    </span>
    <AttentionDot v-if="unread" attention="unread" />
    <template v-if="archivedBy">
      <span
        v-if="archivedBy.id === fork.id"
        class="archived"
        role="img"
        :aria-label="archivedLabel"
        :title="archivedLabel"
      >
        <MediaIcon name="archive" />
      </span>
      <RouterLink
        v-else
        class="archived"
        :to="`/e/${explorationId}/f/${archivedBy.id}`"
        :aria-label="archivedLabel"
        :title="archivedLabel"
      >
        <MediaIcon name="archive" />
      </RouterLink>
    </template>
  </span>
</template>

<style scoped>
.fork-title-icons {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  align-self: center;
}

.bookmarks svg {
  display: block;
  width: 1.25rem;
  height: 1.5rem;
}

.bookmarks path {
  fill: var(--caution);
}

.bookmarks text {
  fill: var(--on-caution);
  font-size: 11px;
  font-weight: 700;
  text-anchor: middle;
  dominant-baseline: middle;
}

.archived {
  display: inline-flex;
  color: var(--caution);
}
</style>
