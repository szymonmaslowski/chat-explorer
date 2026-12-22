<script setup lang="ts">
import { computed } from 'vue';
import ChatSettings from '../components/ChatSettings.vue';
import ExplorationHeader from '../components/ExplorationHeader.vue';
import { scrollAreaAttribute } from '../lib/page-scroll';
import { openExploration } from '../stores/exploration';

// The chat's settings, and a fork's when opened from one, in place of the conversation. The
// header stays where the fork's page has it, so opening and closing the settings moves nothing.
const props = defineProps<{ explorationId: string; forkId?: string }>();

const state = computed(() => openExploration(props.explorationId));
const fork = computed(() => (props.forkId ? state.value.forks.get(props.forkId) : undefined));
const run = computed(() => (fork.value ? state.value.forkRuns.get(fork.value.id) : undefined));
</script>

<template>
  <div class="page settings-view fixed-frame">
    <ExplorationHeader :state="state" page="settings" :fork="fork" class="top" />
    <div class="scroll-area" :[scrollAreaAttribute]="''">
      <p v-if="state.status === 'loading'" class="muted">Loading…</p>
      <ChatSettings
        v-else-if="state.exploration"
        :exploration="state.exploration"
        :fork="fork"
        :run="run"
      />
      <p v-else class="muted">This chat is not available.</p>
    </div>
  </div>
</template>

<style scoped>
.top {
  position: relative;
  z-index: 6;
  background: var(--background);
}

.scroll-area {
  padding-top: 1rem;
}
</style>
