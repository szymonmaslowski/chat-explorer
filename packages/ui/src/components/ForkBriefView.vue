<script setup lang="ts">
import type { ForkBrief } from '@shared/brief';

defineProps<{ brief: ForkBrief | null }>();
</script>

<template>
  <section class="fork-brief" aria-label="Brief">
    <p v-if="brief" class="brief-text">{{ brief.text }}</p>
    <p v-else class="muted">No brief yet.</p>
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
</style>
