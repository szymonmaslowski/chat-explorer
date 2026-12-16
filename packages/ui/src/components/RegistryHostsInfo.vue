<script setup lang="ts">
import { packageRegistries, type RegistryName } from '@shared/network';
import { ref } from 'vue';

// An "i" beside a registry checkbox that lists the hosts the checkbox allows. It opens on a tap or
// Enter and closes on Escape or when focus leaves, so it works without a hover.
const props = defineProps<{ name: RegistryName }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const closeWhenFocusLeaves = (event: FocusEvent) => {
  if (!root.value?.contains(event.relatedTarget as Node | null)) open.value = false;
};
</script>

<template>
  <span ref="root" class="info" @focusout="closeWhenFocusLeaves" @keydown.esc="open = false">
    <button
      type="button"
      class="icon"
      :aria-expanded="open"
      :aria-label="`Hosts for ${props.name}`"
      @click="open = !open"
    >
      i
    </button>
    <ul v-if="open" class="hosts" role="note">
      <li v-for="host in packageRegistries[props.name].hosts" :key="host">{{ host }}</li>
    </ul>
  </span>
</template>

<style scoped>
.info {
  position: relative;
  display: inline-flex;
}

.icon {
  width: 1.4rem;
  height: 1.4rem;
  padding: 0;
  border-radius: 50%;
  font-size: 0.8em;
  font-style: italic;
  line-height: 1;
}

.hosts {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 10;
  margin: 0.2rem 0 0;
  padding: 0.4rem 0.6rem;
  list-style: none;
  background: var(--surface, Canvas);
  color: var(--text, CanvasText);
  border: 1px solid var(--border, currentColor);
  border-radius: 0.4rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.85em;
  white-space: nowrap;
}
</style>
