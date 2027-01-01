<script setup lang="ts">
import { updateGroupLabel } from '../lib/updates';
import MediaIcon from './MediaIcon.vue';

// A run of unread updates, folded into one line until the reader opens it.
defineProps<{ count: number }>();
const emit = defineEmits<{ open: [] }>();
</script>

<template>
  <div class="update-group" data-unread>
    <button
      type="button"
      class="update-group-toggle"
      aria-expanded="false"
      title="Show these updates"
      @click="emit('open')"
    >
      <MediaIcon name="chevron-down" />
      {{ updateGroupLabel(count) }}
    </button>
  </div>
</template>

<style scoped>
.update-group {
  margin-block: 0.6rem;
}

.update-group-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.2rem 0.4rem;
  border: none;
  background: none;
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  cursor: pointer;
}
</style>
