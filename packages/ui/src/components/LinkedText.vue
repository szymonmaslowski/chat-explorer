<script setup lang="ts">
import { linkedTextHtml } from '@shared/reference-chips';
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { armChipInline, chipAt } from '../lib/reference-click';
import { referenceLookup } from '../lib/reference-lookup';

// Plain text with its references as chips, for a text that is not markdown, such as a quote. The
// chips are written by the same function as in markdown. With `link` off, a chip is only shown:
// inside a button or a link, it cannot be a link itself.
const props = withDefaults(defineProps<{ text: string; explorationId: string; link?: boolean }>(), {
  link: true,
});

const router = useRouter();
// Plain text has no sections: a chip in it shows its button right after itself.
function armChipOf(event: MouseEvent) {
  const chip = chipAt(event);
  if (!chip) return;
  event.preventDefault();
  armChipInline(event, chip, router);
}

const html = computed(() =>
  linkedTextHtml(props.text, referenceLookup(props.explorationId), props.link),
);
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -->
  <span @click="armChipOf" v-html="html" />
</template>
