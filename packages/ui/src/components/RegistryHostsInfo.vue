<script lang="ts">
import { ref } from 'vue';

// Only one popover is open at a time, across all the boxes on the page.
const openName = ref<string | null>(null);
</script>

<script setup lang="ts">
import { packageRegistries, type RegistryName } from '@shared/network';
import { computed, nextTick, onBeforeUnmount, onMounted, useId } from 'vue';

// An "i" beside a registry checkbox that lists the hosts the checkbox allows. It opens on a tap or
// Enter, and closes on a second tap, a tap elsewhere, Escape or when focus leaves, so it works
// without a hover and where a tapped button takes no focus.
const props = defineProps<{ name: RegistryName }>();

const listId = useId();
const instanceKey = `${props.name}:${listId}`;
const open = computed(() => openName.value === instanceKey);
const root = ref<HTMLElement | null>(null);
const list = ref<HTMLElement | null>(null);
const shift = ref(0);

const edgeGap = 8;
async function toggle() {
  if (open.value) {
    openName.value = null;
    return;
  }
  shift.value = 0;
  openName.value = instanceKey;
  await nextTick();
  // Slide the list back inside the screen when the box sits near its right edge.
  const right = list.value?.getBoundingClientRect().right ?? 0;
  shift.value = Math.min(0, document.documentElement.clientWidth - edgeGap - right);
}
const close = () => {
  if (open.value) openName.value = null;
};
const closeWhenFocusLeaves = (event: FocusEvent) => {
  if (!root.value?.contains(event.relatedTarget as Node | null)) close();
};
const closeOnOutsidePress = (event: PointerEvent) => {
  if (!root.value?.contains(event.target as Node)) close();
};
onMounted(() => document.addEventListener('pointerdown', closeOnOutsidePress));
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeOnOutsidePress);
  close();
});
</script>

<template>
  <span ref="root" class="info" @focusout="closeWhenFocusLeaves" @keydown.esc="close">
    <button
      type="button"
      class="icon"
      :aria-expanded="open"
      :aria-controls="listId"
      :aria-label="`Hosts for ${props.name}`"
      @click="toggle"
    >
      i
    </button>
    <ul
      v-if="open"
      :id="listId"
      role="list"
      ref="list"
      class="hosts"
      :style="{ left: `${shift}px` }"
    >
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
  width: 2.2rem;
  height: 2.2rem;
  padding: 0;
  border-radius: 50%;
  font-size: 0.8em;
  font-style: italic;
  line-height: 1;
}

.hosts {
  position: absolute;
  top: 100%;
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
  width: max-content;
  max-width: calc(100vw - 1rem);
  overflow-wrap: anywhere;
}
</style>
