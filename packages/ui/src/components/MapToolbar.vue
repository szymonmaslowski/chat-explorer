<script setup lang="ts">
import type { MapView } from '../lib/board';
import MediaIcon from './MediaIcon.vue';

defineProps<{
  view: MapView;
  archivedOnly: boolean;
  archivedCount: number;
  workingOnly: boolean;
  workingCount: number;
}>();
const emit = defineEmits<{
  view: [view: MapView];
  archived: [shown: boolean];
  working: [shown: boolean];
}>();
</script>

<template>
  <div class="map-toolbar">
    <button
      v-if="view === 'board'"
      type="button"
      class="working-filter"
      title="Show only the forks working now"
      :aria-pressed="workingOnly"
      @click="emit('working', !workingOnly)"
    >
      <span class="dot" aria-hidden="true" />Working ({{ workingCount }})
    </button>
    <button
      v-if="archivedCount > 0 || archivedOnly"
      type="button"
      class="icon-button"
      :aria-label="`Show only archived forks (${archivedCount})`"
      :title="`Show only archived forks (${archivedCount})`"
      :aria-pressed="archivedOnly"
      @click="emit('archived', !archivedOnly)"
    >
      <MediaIcon name="archive" />
    </button>
    <div class="segmented">
      <button
        type="button"
        class="icon-button"
        aria-label="Board view"
        title="Board view"
        :aria-pressed="view === 'board'"
        @click="emit('view', 'board')"
      >
        <MediaIcon name="board" />
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label="Graph view"
        title="Graph view"
        :aria-pressed="view === 'graph'"
        @click="emit('view', 'graph')"
      >
        <MediaIcon name="graph" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.map-toolbar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.map-toolbar button[aria-pressed='true'] {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.working-filter {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-right: auto;
  font-size: 0.85rem;
  white-space: nowrap;
}

.working-filter .dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: var(--text-muted);
}

.working-filter[aria-pressed='true'] .dot {
  background: var(--warning);
}

.segmented {
  display: inline-flex;
}

.segmented button:first-child {
  border-radius: 6px 0 0 6px;
}

.segmented button:last-child {
  border-left: none;
  border-radius: 0 6px 6px 0;
}
</style>
