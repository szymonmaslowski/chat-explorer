<script setup lang="ts">
import type { BoardBefore, RequestAction } from '@shared/requests';
import type { BoardColumn, Fork, Note, NoteGroup } from '@shared/types';
import { computed } from 'vue';
import { boardChange } from '../lib/board-requests';
import LinkedText from './LinkedText.vue';

// What a board request or a note deletion changes, read-only: where things were and where they
// go, or the note that goes.
const props = defineProps<{
  action: Extract<RequestAction, { kind: 'board' | 'note_deletion' }>;
  before: BoardBefore | undefined;
  explorationId: string;
  forks: Map<string, Fork>;
  columns: BoardColumn[];
  notes: Map<string, Note>;
  noteGroups: Map<string, NoteGroup>;
  // The card waits: places are counted on the board as it is now.
  live: boolean;
}>();

// How much of a deleted note's text shows: enough to recognise it.
const excerptLines = 3;
const excerptLength = 300;

const change = computed(() =>
  props.action.kind === 'board'
    ? boardChange(props.action.input, props.before, {
        forks: props.forks,
        columns: props.columns,
        live: props.live,
      })
    : null,
);

const note = computed(() => {
  if (props.action.kind !== 'note_deletion') return null;
  const found = props.notes.get(props.action.noteId);
  if (!found) return null;
  const description = found.description.trim();
  const excerpt = description
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, excerptLines)
    .join('\n')
    .slice(0, excerptLength);
  return {
    title: found.topic || description.split('\n')[0]!.slice(0, 80) || 'Untitled note',
    group: props.noteGroups.get(found.groupId)?.name ?? null,
    // Without a topic the title is the start of the text already.
    excerpt: found.topic ? excerpt : excerpt.split('\n').slice(1).join('\n'),
  };
});
</script>

<template>
  <div class="change">
    <template v-if="change?.kind === 'move'">
      <p class="places">
        <template v-if="change.from !== null">
          <span class="from">{{ change.from }}</span>
          <span class="arrow" aria-label="to">→</span>
        </template>
        <span class="to"><LinkedText :text="change.to" :exploration-id="explorationId" /></span>
      </p>
    </template>
    <template v-else-if="change?.kind === 'deletion'">
      <p v-if="change.forkIds === null">Its forks go to Ungrouped.</p>
      <p v-else-if="change.forkIds.length === 0">It holds no forks.</p>
      <template v-else>
        <p>These forks go to Ungrouped:</p>
        <ul class="forks">
          <li v-for="forkId in change.forkIds" :key="forkId">
            <LinkedText :text="forkId" :exploration-id="explorationId" />
          </li>
        </ul>
      </template>
    </template>
    <template v-else-if="action.kind === 'note_deletion'">
      <div v-if="note" class="note">
        <p>
          <strong class="note-title">{{ note.title }}</strong>
          <span v-if="note.group" class="muted"> in {{ note.group }}</span>
        </p>
        <p v-if="note.excerpt" class="excerpt">{{ note.excerpt }}</p>
      </div>
      <p v-else class="muted">This note no longer exists.</p>
    </template>
  </div>
</template>

<style scoped>
.change {
  padding: 0.3rem 0 0.2rem 1.6rem;
  font-size: 0.85rem;
}

p {
  margin: 0.15rem 0;
}

.places {
  display: flex;
  flex-wrap: wrap;
  gap: 0.2rem 0.4rem;
  align-items: baseline;
}

.from {
  color: var(--text-muted);
}

.arrow {
  color: var(--text-muted);
}

.forks {
  margin: 0.15rem 0 0;
  padding-left: 1rem;
}

.note {
  border-left: 2px solid var(--border);
  padding-left: 0.5rem;
}

.excerpt {
  white-space: pre-line;
  overflow-wrap: anywhere;
  color: var(--text-muted);
}
</style>
