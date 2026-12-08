<script setup lang="ts">
import { theme, themes, type Theme } from '../lib/theme';

// In a menu it is an item with its name written out, and stays open so the themes can be tried.
defineProps<{ menuItem?: boolean }>();

const labels: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const icons: Record<Theme, string> = { system: '◐', light: '☀︎', dark: '☾' };

function next() {
  theme.value = themes[(themes.indexOf(theme.value) + 1) % themes.length]!;
}
</script>

<template>
  <button v-if="menuItem" type="button" role="menuitem" title="Switch the theme" @click="next">
    <span class="menu-icon" aria-hidden="true">{{ icons[theme] }}</span
    >Theme: {{ labels[theme] }}
  </button>
  <button
    v-else
    type="button"
    class="theme-switch"
    :title="`Theme: ${labels[theme]}`"
    :aria-label="`Theme: ${labels[theme]}`"
    @click="next"
  >
    {{ icons[theme] }}
  </button>
</template>

<style scoped>
.theme-switch {
  flex: none;
  width: 1.9rem;
  padding: 0.15rem 0;
  font-size: 0.95rem;
  line-height: 1.2;
}

.menu-icon {
  width: 1rem;
  text-align: center;
}

@media (pointer: coarse) {
  .theme-switch {
    font-size: 1.2rem;
  }
}
</style>
