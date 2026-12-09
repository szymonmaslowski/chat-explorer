<script setup lang="ts">
import type { Fork } from '@shared/types';
import { ref } from 'vue';
import { api, ApiError } from '../api';
import { forkTitle } from '../lib/conversation';
import ConfirmButton from './ConfirmButton.vue';
import MediaIcon from './MediaIcon.vue';
import { notOffline, offline } from '../lib/online';

// Drawn as a menu item in the fork's actions menu, or as an icon button beside its name.
const props = defineProps<{
  explorationId: string;
  fork: Fork;
  archivedBy: Fork | null;
  inMenu: boolean;
}>();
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
  <div class="fork-archive" :class="{ 'in-menu': inMenu }">
    <span v-if="error" class="error" role="alert">{{ error }}</span>
    <ConfirmButton
      v-if="!archivedBy"
      label="Archive fork"
      :title="offline ? notOffline : 'Archive fork'"
      :disabled="offline"
      :role="inMenu ? 'menuitem' : undefined"
      :class="{ 'icon-button': !inMenu }"
      @confirm="setArchived(true)"
    >
      <MediaIcon name="archive" /><span :class="{ 'visually-hidden': !inMenu }">Archive fork</span>
    </ConfirmButton>
    <button
      v-else
      type="button"
      :role="inMenu ? 'menuitem' : undefined"
      :class="{ 'icon-button': !inMenu }"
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
      <MediaIcon name="unarchive" /><span :class="{ 'visually-hidden': !inMenu }">Restore</span>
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

.fork-archive.in-menu {
  flex-direction: column;
  align-items: stretch;
  gap: 0.15rem;
}

.error {
  color: var(--danger);
}

.in-menu .error {
  order: 1;
  padding: 0 0.5rem;
  font-size: 0.8rem;
}
</style>
