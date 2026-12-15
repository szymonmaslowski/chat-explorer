<script setup lang="ts">
import type { Fork } from '@shared/types';
import { computed } from 'vue';
import AttentionDot from './AttentionDot.vue';
import MediaIcon from './MediaIcon.vue';

// What a glance at the fork's name should tell: its bookmarks, an answer not read yet, and that it
// is archived. The bookmarks badge is also the way to the fork's list of bookmarks.
const props = defineProps<{
  fork: Fork;
  bookmarkCount: number;
  unread: boolean;
  bookmarksOpen: boolean;
}>();
defineEmits<{ toggleBookmarks: [] }>();

const bookmarksLabel = computed(() => `Bookmarks (${props.bookmarkCount})`);
const archived = computed(() => props.fork.archivedAt !== null);
</script>

<template>
  <span v-if="bookmarkCount > 0 || unread || archived" class="fork-title-icons">
    <button
      v-if="bookmarkCount > 0"
      type="button"
      class="bookmarks"
      :aria-label="bookmarksLabel"
      :aria-expanded="bookmarksOpen"
      :title="bookmarksLabel"
      @click="$emit('toggleBookmarks')"
    >
      <svg viewBox="0 0 20 24" aria-hidden="true">
        <path d="M3 1h14a1 1 0 0 1 1 1v21l-8-5-8 5V2a1 1 0 0 1 1-1z" />
        <text x="10" y="11">{{ bookmarkCount > 99 ? '99+' : bookmarkCount }}</text>
      </svg>
    </button>
    <AttentionDot v-if="unread" attention="unread" />
    <span v-if="archived" class="archived" role="img" aria-label="Archived" title="Archived">
      <MediaIcon name="archive" />
    </span>
  </span>
</template>

<style scoped>
.fork-title-icons {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  align-self: center;
}

.bookmarks {
  position: relative;
  display: inline-flex;
  min-width: 0;
  min-height: 0;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
}

/* A thumb-sized target around the small badge, without moving the icon or growing the row. Its
   sides stay inside the gap to the buttons beside the name, so it never covers them. */
.bookmarks::before {
  content: '';
  position: absolute;
  inset: -0.5rem;
}

@media (pointer: coarse) {
  .bookmarks::before {
    inset: -0.75rem -0.55rem;
  }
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
