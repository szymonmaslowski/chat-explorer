<script setup lang="ts">
import type { Fork } from '@shared/types';
import { computed, ref } from 'vue';
import { api, ApiError } from '../api';
import ConfirmButton from './ConfirmButton.vue';
import MediaIcon from './MediaIcon.vue';
import { notOffline, offline } from '../lib/online';

const props = defineProps<{ explorationId: string; fork: Fork }>();

const archived = computed(() => props.fork.archivedAt !== null);
const error = ref('');

async function setArchived(archive: boolean) {
  error.value = '';
  try {
    await (archive ? api.archiveFork(props.fork.id) : api.unarchiveFork(props.fork.id));
  } catch (failure) {
    error.value = failure instanceof ApiError ? failure.message : 'Something went wrong.';
  }
}
</script>

<template>
  <div class="fork-archive">
    <span v-if="error" class="error" role="alert">{{ error }}</span>
    <ConfirmButton
      v-if="!archived"
      label="Archive fork"
      :title="offline ? notOffline : 'Archive fork'"
      :disabled="offline"
      class="icon-button"
      @confirm="setArchived(true)"
    >
      <MediaIcon name="archive" /><span class="visually-hidden">Archive fork</span>
    </ConfirmButton>
    <button
      v-else
      type="button"
      class="icon-button"
      aria-label="Restore"
      :disabled="offline"
      :title="offline ? notOffline : 'Restore this fork'"
      @click="setArchived(false)"
    >
      <MediaIcon name="unarchive" />
    </button>
  </div>
</template>

<style scoped>
.fork-archive {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.error {
  color: var(--danger);
}
</style>
