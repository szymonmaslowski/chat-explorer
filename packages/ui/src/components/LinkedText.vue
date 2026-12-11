<script setup lang="ts">
import type { PrefixedKind } from '@shared/ids';
import { findReferences, referenceLabel } from '@shared/references';
import { insertedAttribute } from '@shared/speech-blocks';
import { computed } from 'vue';
import { referenceLookup } from '../lib/reference-lookup';

// Plain text with its references as chips, for a text that is not markdown, such as a quote.
// With `link` off, a chip is only shown: inside a button or a link, it cannot be a link itself.
const props = withDefaults(defineProps<{ text: string; explorationId: string; link?: boolean }>(), {
  link: true,
});

const parts = computed(() => {
  const lookup = referenceLookup(props.explorationId);
  const result: (
    | { text: string }
    | { text: string; kind: PrefixedKind; id: string; title: string; href: string; muted: boolean }
  )[] = [];
  let position = 0;
  for (const match of findReferences(props.text)) {
    const target = lookup(match);
    if (!target) continue;
    if (match.start > position) result.push({ text: props.text.slice(position, match.start) });
    result.push({
      text: props.text.slice(match.start, match.end),
      kind: match.kind,
      id: match.id,
      title: target.title,
      href: target.href,
      muted: target.muted === true,
    });
    position = match.end;
  }
  if (position < props.text.length) result.push({ text: props.text.slice(position) });
  return result;
});
</script>

<template>
  <template v-for="(part, index) in parts" :key="index">
    <template v-if="!('id' in part)">{{ part.text }}</template>
    <component
      :is="link ? 'a' : 'span'"
      v-else
      class="ref-chip"
      :class="{ 'ref-muted': part.muted }"
      :href="link ? part.href : undefined"
      :data-ref-kind="part.kind"
      :data-ref-id="part.id"
      :data-title="part.title"
      :title="referenceLabel(part.id, part.title)"
      :aria-label="referenceLabel(part.id, part.title)"
    >
      <span class="ref-source">{{ part.text }}</span>
      <span class="ref-label" v-bind="{ [insertedAttribute]: '' }" aria-hidden="true">
        <span class="ref-id">{{ part.id }}</span>
        <span v-if="part.title" class="ref-title">{{ part.title }}</span>
      </span>
    </component>
  </template>
</template>
