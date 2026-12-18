<script setup lang="ts">
import type { ActionRequest } from '@shared/requests';
import type { Fork, MessageHead, Note, NoteGroup } from '@shared/types';
import { computed } from 'vue';
import {
  deciderSummary,
  kindsSummary,
  problemCounts,
  requestSegments,
  type RequestSegment,
} from '../lib/requests';
import { openRequestGroups } from '../stores/open-request-groups';
import RequestCard from './RequestCard.vue';

// The request cards at one spot of the conversation. Handled cards next to each other fold into
// one row; a card still waiting, or one the reader saw waiting on this page, shows in full.
const props = defineProps<{
  requests: readonly ActionRequest[];
  keptOpen: ReadonlySet<string>;
  explorationId: string;
  forks: Map<string, Fork>;
  noteGroups: Map<string, NoteGroup>;
  notes: Map<string, Note>;
  credentialNames: string[];
  messages: Map<string, MessageHead>;
  bodies: Map<string, string>;
}>();
const emit = defineEmits<{ decided: [request: ActionRequest] }>();

const segments = computed(() => requestSegments(props.requests, props.keptOpen));

type Group = Extract<RequestSegment, { kind: 'group' }>;
const keyOf = (group: Group) => group.requests[0]!.id;
// Open while any of its cards is in the set: a group can gain a card in front of it, when a card
// kept in full folds on the next visit, and should stay as the reader left it.
const isOpen = (group: Group) =>
  group.requests.some((request) => openRequestGroups.has(request.id));
function toggle(group: Group) {
  if (!isOpen(group)) return openRequestGroups.add(keyOf(group));
  for (const request of group.requests) openRequestGroups.delete(request.id);
}
</script>

<template>
  <template
    v-for="segment in segments"
    :key="segment.kind === 'card' ? segment.request.id : keyOf(segment)"
  >
    <RequestCard
      v-if="segment.kind === 'card'"
      :request="segment.request"
      :exploration-id="explorationId"
      :forks="forks"
      :note-groups="noteGroups"
      :notes="notes"
      :credential-names="credentialNames"
      :messages="messages"
      :bodies="bodies"
      @decided="emit('decided', $event)"
    />
    <div v-else class="request-group">
      <button
        type="button"
        class="row"
        :aria-expanded="isOpen(segment)"
        :aria-controls="isOpen(segment) ? `rg-${keyOf(segment)}` : undefined"
        @click="toggle(segment)"
      >
        <span class="first">
          <span class="label">Requests</span>
          <span class="kinds">{{ kindsSummary(segment.requests) }}</span>
          <span
            v-for="problem in problemCounts(segment.requests)"
            :key="problem.outcome"
            class="problem"
            :class="problem.outcome"
            >{{ problem.count }} {{ problem.label }}</span
          >
        </span>
        <span class="who">{{ deciderSummary(segment.requests) }}</span>
        <span class="toggle" aria-hidden="true">{{ isOpen(segment) ? '▾' : '▸' }}</span>
      </button>
      <div v-if="isOpen(segment)" :id="`rg-${keyOf(segment)}`">
        <RequestCard
          v-for="request in segment.requests"
          :key="request.id"
          :request="request"
          :exploration-id="explorationId"
          :forks="forks"
          :note-groups="noteGroups"
          :notes="notes"
          :credential-names="credentialNames"
          :messages="messages"
          :bodies="bodies"
          @decided="emit('decided', $event)"
        />
      </div>
    </div>
  </template>
</template>

<style scoped>
.request-group {
  margin: 0.5rem 0;
}

.row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.1rem 0.6rem;
  width: 100%;
  padding: 0.3rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface-muted);
  color: var(--text-muted);
  font-size: 0.8rem;
  text-align: left;
}

.first {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.6rem;
  flex: 1 1 auto;
  min-width: 0;
}

.label {
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.kinds {
  color: var(--text);
}

.problem {
  font-weight: 600;
}

.problem.failed {
  color: var(--danger);
}

.problem.rejected,
.problem.skipped {
  color: var(--warning);
}

.toggle {
  margin-left: auto;
}
</style>
