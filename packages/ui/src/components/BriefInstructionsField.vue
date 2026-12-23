<script setup lang="ts">
import { briefInstructionsMaxLength } from '@shared/brief';
import { computed, ref, watch } from 'vue';
import { offline } from '../lib/online';
import { outbox } from '../stores/outbox';

// The user's rules for how forks write their Brief, for a chat or one fork. The parent saves them
// through the outbox, so they work offline; the field follows a change from another device until it
// is edited here.
const props = defineProps<{
  saved: string;
  // The outbox subject of the change that saves them.
  subject: string;
  label: string;
  placeholder: string;
}>();
const emit = defineEmits<{ save: [text: string] }>();

const text = ref(props.saved);
const edited = computed(() => text.value.trim() !== props.saved);
watch(
  () => props.saved,
  (saved, previous) => {
    if (text.value.trim() === previous) text.value = saved;
  },
);
const unsent = computed(() => offline.value && outbox.isPending(props.subject));
</script>

<template>
  <div class="brief-instructions-field">
    <label class="brief-instructions">
      {{ label }}
      <textarea
        v-model="text"
        rows="4"
        :maxlength="briefInstructionsMaxLength"
        :placeholder="placeholder"
      />
    </label>
    <p class="hint"><slot /></p>
    <div class="brief-instructions-actions">
      <button type="button" :disabled="!edited" @click="emit('save', text.trim())">Save</button>
      <span v-if="unsent" class="hint">Not sent yet</span>
    </div>
  </div>
</template>

<style scoped>
.brief-instructions-field {
  align-self: stretch;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.brief-instructions {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.brief-instructions textarea {
  font: inherit;
  width: 100%;
  resize: vertical;
}

.brief-instructions-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.hint {
  margin: 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}
</style>
