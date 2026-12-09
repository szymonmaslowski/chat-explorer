<script setup lang="ts">
import type { Fork } from '@shared/types';
import { ref } from 'vue';
import { api, ApiError } from '../api';
import { forkTitle } from '../lib/conversation';
import ConfirmButton from './ConfirmButton.vue';
import MediaIcon from './MediaIcon.vue';
import { notOffline, offline } from '../lib/online';

const props = defineProps<{ explorationId: string; fork: Fork; archivedBy: Fork | null }>();
// Sent once archiving or restoring went through, so the menu holding it can close; a failure stays
// shown in the menu.
const emit = defineEmits<{ done: [] }>();

const error = ref('');

async function setArchived(archive: boolean) {
  error.value = '';
  try {
    await (archive ? api.archiveFork(props.fork.id) : api.unarchiveFork(props.archivedBy!.id));
    emit('done');
  } catch (failure) {
    error.value = failure instanceof ApiError ? failure.message : 'Something went wrong.';
  }
}
</script>

<template>
  <div class="fork-archive">
    <span v-if="error" class="error" role="alert">{{ error }}</span>
    <ConfirmButton
      v-if="!archivedBy"
      label="Archive fork"
      :title="offline ? notOffline : 'Archive fork'"
      :disabled="offline"
      role="menuitem"
      @confirm="setArchived(true)"
    >
      <MediaIcon name="archive" />Archive fork
    </ConfirmButton>
    <button
      v-else
      type="button"
      role="menuitem"
      :disabled="offline"
      :title="
        offline
          ? notOffline
          : archivedBy.id === fork.id
            ? 'Restore this fork'
            : `Restore ${forkTitle(archivedBy)}`
      "
      @click="setArchived(false)"
    >
      <MediaIcon name="unarchive" />Restore
    </button>
  </div>
</template>

<style scoped>
.fork-archive {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.error {
  order: 1;
  padding: 0 0.5rem;
  font-size: 0.8rem;
  color: var(--danger);
}
</style>
