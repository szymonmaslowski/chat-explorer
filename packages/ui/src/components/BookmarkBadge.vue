<script setup lang="ts">
defineProps<{ count: number }>();
</script>

<template>
  <svg class="bookmark-badge" viewBox="0 0 20 24" aria-hidden="true">
    <path d="M3 1h14a1 1 0 0 1 1 1v21l-8-5-8 5V2a1 1 0 0 1 1-1z" />
    <text x="10" y="11">{{ count > 99 ? '99+' : count }}</text>
  </svg>
</template>

<style scoped>
.bookmark-badge {
  display: block;
  width: 1.25rem;
  height: 1.5rem;
}

.bookmark-badge path {
  fill: var(--caution);
}

.bookmark-badge text {
  fill: var(--on-caution);
  font-size: 11px;
  font-weight: 700;
  text-anchor: middle;
  dominant-baseline: middle;
}
</style>
