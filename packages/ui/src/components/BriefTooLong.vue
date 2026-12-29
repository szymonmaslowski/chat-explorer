<script setup lang="ts">
import { briefMaxLength } from '@shared/brief';
import { renderMarkdown } from '@shared/markdown';
import { computed } from 'vue';
import { referenceLookup } from '../lib/reference-lookup';

// A Brief the agent wrote over the limit, so not kept: folded, so nothing is lost, and never shown
// as the fork's Brief or as part of an answer.
const props = defineProps<{
  text: string;
  // The whole Brief's, when only the start of it was kept as `text`.
  length?: number;
  explorationId: string;
}>();
const length = computed(() => props.length ?? props.text.length);
const html = computed(() =>
  renderMarkdown(props.text, undefined, undefined, referenceLookup(props.explorationId)),
);
</script>

<template>
  <details class="brief-too-long">
    <summary>
      Brief too long, not saved ({{ length.toLocaleString('en-GB') }} of
      {{ briefMaxLength.toLocaleString('en-GB') }} characters)
    </summary>
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div class="brief-too-long-text" v-html="html" />
    <p v-if="length > text.length" class="cut">
      Cut here: the first {{ text.length.toLocaleString('en-GB') }} characters are shown.
    </p>
  </details>
</template>

<style scoped>
.brief-too-long {
  margin-top: 0.75rem;
  padding: 0.5rem 0.75rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius);
  font-size: 0.85rem;
  color: var(--text-muted);
}

.brief-too-long summary {
  cursor: pointer;
}

.cut {
  margin: 0.5rem 0 0;
  font-style: italic;
}

.brief-too-long-text {
  margin-top: 0.5rem;
  overflow-wrap: anywhere;
  color: var(--text);
}
</style>
