<script setup lang="ts">
import { linkedTextHtml } from '@shared/reference-chips';
import { computed } from 'vue';
import { referenceLookup } from '../lib/reference-lookup';

// Plain text with its references as chips, for a text that is not markdown, such as a quote. The
// chips are written by the same function as in markdown. With `link` off, a chip is only shown:
// inside a button or a link, it cannot be a link itself.
const props = withDefaults(defineProps<{ text: string; explorationId: string; link?: boolean }>(), {
  link: true,
});

const html = computed(() =>
  linkedTextHtml(props.text, referenceLookup(props.explorationId), props.link),
);
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -->
  <span v-html="html" />
</template>
