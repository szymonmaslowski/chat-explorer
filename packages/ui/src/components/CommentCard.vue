<script setup lang="ts">
import { renderComment } from '@shared/markdown';
import type { Comment, CommentChanges, CommentType } from '@shared/types';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useAutosave } from '../composables/useAutosave';
import { useExpandedArea } from '../composables/useExpandedArea';
import { useRouter } from 'vue-router';
import { forkableFrom, isSentMessageComment } from '../lib/conversation';
import { scrollToAndFlash } from '../lib/flash';
import { scrollPageBy } from '../lib/page-scroll';
import { insertAtCursor } from '../lib/insert-text';
import { sortedGroups } from '../lib/notes';
import { armChip, chipAt } from '../lib/reference-click';
import { referenceLookup } from '../lib/reference-lookup';
import { transferredFiles } from '../lib/transferred-files';
import { openExploration } from '../stores/exploration';
import { explorationIndex } from '../stores/exploration-index';
import { commentFilesOwner, restoreFileDrafts, useFileDrafts } from '../stores/file-drafts';
import {
  confirmJoining,
  forkJoining,
  startJoining,
  stopJoining,
  togglePicked,
} from '../stores/fork-joining';
import { newId, outbox } from '../stores/outbox';
import AttachButton from './AttachButton.vue';
import BoardColumnPicker from './BoardColumnPicker.vue';
import CommentTypePicker from './CommentTypePicker.vue';
import NoteGroupPicker from './NoteGroupPicker.vue';
import ConfirmButton from './ConfirmButton.vue';
import CopyableId from './CopyableId.vue';
import DictationButton from './DictationButton.vue';
import ExpandButton from './ExpandButton.vue';
import FileDraftList from './FileDraftList.vue';
import LinkedText from './LinkedText.vue';
import FileLinks from './FileLinks.vue';
import ListenButton from './ListenButton.vue';
import MediaIcon from './MediaIcon.vue';
import { offline } from '../lib/online';

const props = defineProps<{
  comment: Comment;
  closable?: boolean;
  // Away from the text, in drafts-only view, the card shows what it quotes.
  showQuote?: boolean;
}>();
const emit = defineEmits<{
  open: [comment: Comment];
  jump: [comment: Comment];
  close: [];
}>();

const card = ref<HTMLElement | null>(null);
const savedFiles = computed(() =>
  [...openExploration(props.comment.explorationId).files.values()].filter(
    (file) =>
      file.commentId === props.comment.id ||
      (isSentMessageComment(props.comment) && file.messageId === props.comment.id),
  ),
);
// While editing, the files are a draft list of their own: added and removed ones count on Save.
const editedFiles = useFileDrafts(() => commentFilesOwner(props.comment.id));
function onEditorPaste(event: ClipboardEvent) {
  const pasted = transferredFiles(event.clipboardData);
  if (pasted.length === 0) return;
  event.preventDefault();
  editedFiles.add(pasted);
}
// Like the files, a type picked while editing counts on Save.
const editedType = ref<CommentType>(props.comment.type);
// The group being picked while editing: a note group (null: a new one) or a board column choice.
const editedNoteGroupId = ref<string | null>(props.comment.noteGroupId);
const editedBoardChoice = ref<string | null>(props.comment.boardColumnChoice);
function openEditedFiles() {
  editedType.value = props.comment.type;
  editedNoteGroupId.value = props.comment.noteGroupId;
  editedBoardChoice.value = props.comment.boardColumnChoice;
  editedFiles.clear();
  restoreFileDrafts(commentFilesOwner(props.comment.id), savedFiles.value);
}
// An editor left open, on this device or another, reopens with its text.
const editing = ref(props.comment.editBody !== null);
if (editing.value) openEditedFiles();
const draftBody = ref(props.comment.editBody ?? '');
const editor = ref<HTMLTextAreaElement | null>(null);
const insertDictation = (text: string) => insertAtCursor(editor.value, draftBody, text);
// The editor expands over the free space; a saved card grows in place, in the conversation.
const expanded = ref(false);
const bodyExpanded = ref(false);
const expandedStyle = useExpandedArea(expanded, { coverDock: false, marginPx: 8 });
watch(editing, (isEditing) => {
  if (!isEditing) expanded.value = false;
  else bodyExpanded.value = false;
});
// Shrinking a long card can leave its top above the sticky header: bring it back into view.
watch(bodyExpanded, async (isExpanded) => {
  if (isExpanded) return;
  await nextTick();
  if (!card.value) return;
  // The header can be scrolled away, and shows again as the page scrolls up: bring the card to
  // the screen's top first, then below the header as it stands there.
  const stickyHeader = () => document.querySelector('[data-sticky-header]');
  if (
    card.value.getBoundingClientRect().top >= (stickyHeader()?.getBoundingClientRect().bottom ?? 0)
  )
    return;
  card.value.scrollIntoView();
  await new Promise(requestAnimationFrame);
  const headerBottom = stickyHeader()?.getBoundingClientRect().bottom ?? 0;
  const overlap = headerBottom + 8 - (card.value?.getBoundingClientRect().top ?? 0);
  if (overlap > 0) scrollPageBy({ top: -overlap });
});
const isDraft = computed(() => props.comment.status === 'draft');
const router = useRouter();
const answer = computed(() =>
  props.comment.status === 'submitted'
    ? (explorationIndex(openExploration(props.comment.explorationId)).answersByComment.value.get(
        props.comment.id,
      ) ?? null)
    : null,
);

// A sent comment leads to Claude's answer, or else to the fork, note or message it made.
const opensTo = computed(() => {
  const { status, createdForkId, createdNoteId, replyMessageId } = props.comment;
  if (status !== 'submitted') return null;
  if (answer.value) return { label: 'Show the answer', title: "Show Claude's answer to it" };
  if (createdForkId) return { label: 'Open the fork', title: 'Open the fork it started' };
  if (createdNoteId) return { label: 'Open the note', title: 'Open the note it became' };
  if (replyMessageId)
    return { label: 'Go to the message', title: 'Go to the message it went with' };
  return null;
});
function open() {
  if (answer.value) goToAnswer();
  else emit('open', props.comment);
}
const toggleSelected = () => update({ selected: !props.comment.selected });

// To the answer's card of this comment when it is on the page, or else to the answer.
function goToAnswer() {
  const message = answer.value;
  if (!message) return;
  const card = document.querySelector<HTMLElement>(
    `#m-${message.id} .answer-card[data-answered-id="${props.comment.id}"]`,
  );
  if (!card) {
    void router.push(`/e/${props.comment.explorationId}/f/${message.forkId}#m-${message.id}`);
    return;
  }
  scrollToAndFlash(card);
}
const bodyElement = ref<HTMLElement | null>(null);
// A comment card has no sections: a chip in its text only shows its own button.
function armChipOf(event: MouseEvent) {
  const chip = chipAt(event);
  if (!chip) return;
  event.preventDefault();
  armChip(event, chip, router);
}
const bodyHtml = computed(() =>
  renderComment(props.comment.body, referenceLookup(props.comment.explorationId)),
);
// A body cut short by its line limit offers to expand, so a long comment can be read whole.
const bodyClipped = ref(false);
function checkBodyClipped() {
  if (bodyExpanded.value || !bodyElement.value) return;
  bodyClipped.value = bodyElement.value.scrollHeight > bodyElement.value.clientHeight + 1;
}
watch(
  () => props.comment.body,
  () => nextTick(checkBodyClipped),
);
const typeLabels: Record<CommentType, string> = { inline: 'Comment', fork: 'Fork', note: 'Note' };

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  resizeObserver = new ResizeObserver(checkBodyClipped);
  if (card.value) resizeObserver.observe(card.value);
});
onBeforeUnmount(() => resizeObserver?.disconnect());

const update = (changes: CommentChanges) =>
  outbox.add({
    type: 'comment.update',
    explorationId: props.comment.explorationId,
    commentId: props.comment.id,
    changes,
  });
const remove = () =>
  outbox.add({
    type: 'comment.delete',
    explorationId: props.comment.explorationId,
    commentId: props.comment.id,
  });

const autosave = useAutosave(() => update({ editBody: draftBody.value }));
watch(draftBody, () => {
  if (editing.value) autosave.changed();
});
watch(
  () => props.comment.editBody,
  (editBody) => {
    if (editBody !== null && !editing.value) {
      draftBody.value = editBody;
      openEditedFiles();
      editing.value = true;
    } else if (editBody === null && editing.value && !autosave.isDirty()) {
      editing.value = false;
    }
  },
);

async function startEditing() {
  draftBody.value = props.comment.body;
  openEditedFiles();
  editing.value = true;
  autosave.finish(() => update({ editBody: props.comment.body }));
  await nextTick();
  editor.value?.focus();
}

// A comment turned into a note starts in the first group, as when the type button does it.
watch(editedType, (type) => {
  if (type === 'note' && props.comment.type !== 'note' && editedNoteGroupId.value === null) {
    editedNoteGroupId.value = firstNoteGroupId();
  }
});
const canSave = computed(() => draftBody.value.trim() !== '' && !editedFiles.uploading.value);
function save() {
  if (!canSave.value) return;
  const fileIds = editedFiles.readyIds.value;
  const changes: CommentChanges = { body: draftBody.value, editBody: null, fileIds };
  if (editedType.value !== props.comment.type) {
    changes.type = editedType.value;
  }
  if (
    editedType.value === 'note' &&
    (props.comment.type !== 'note' || editedNoteGroupId.value !== props.comment.noteGroupId)
  ) {
    changes.noteGroupId = editedNoteGroupId.value;
  }
  if (editedType.value === 'fork' && editedBoardChoice.value !== props.comment.boardColumnChoice) {
    changes.boardColumnChoice = editedBoardChoice.value;
  }
  autosave.finish(() => update(changes));
  editedFiles.clear();
  editing.value = false;
}

// A comment that was never saved has nothing to go back to, so cancelling deletes it.
function cancelEditing() {
  editedFiles.discard();
  autosave.finish(() => (props.comment.body ? update({ editBody: null }) : remove()));
  editing.value = false;
}

// A general comment quotes nothing: it is about the whole conversation, and can become a note.
const parentForkId = computed(
  () => openExploration(props.comment.explorationId).messages.get(props.comment.messageId)?.forkId,
);
const isGeneral = computed(() => props.comment.quote === '');
const forkable = computed(
  () =>
    props.comment.type === 'fork' ||
    forkableFrom(props.comment.messageId, openExploration(props.comment.explorationId)),
);
const firstNoteGroupId = () =>
  sortedGroups(openExploration(props.comment.explorationId).noteGroups)[0]?.id ?? null;
function toggleType(target: 'fork' | 'note') {
  if (props.comment.type === target) return update({ type: 'inline' });
  update(target === 'note' ? { type: 'note', noteGroupId: firstNoteGroupId() } : { type: 'fork' });
}
// A comment in a fork group is a plain comment of the group's fork: the group carries the fork.
const grouped = computed(() => props.comment.forkGroupId !== null);
const shownType = computed(() => (grouped.value ? 'inline' : props.comment.type));
const joinable = computed(() => isDraft.value && props.comment.type !== 'note');
// In joining mode the starting comment confirms or cancels (its group does, when it is in one),
// the other comments can be picked, and notes wait dimmed.
const joinRole = computed(() => {
  if (forkJoining.startId === null) return null;
  if (forkJoining.startId === props.comment.id) return grouped.value ? 'fixed' : 'start';
  return joinable.value ? 'pickable' : 'dimmed';
});
const pickedToJoin = computed(
  () => joinRole.value === 'pickable' && forkJoining.picked.has(props.comment.id),
);
const join = () => startJoining(props.comment, []);
const leaveGroup = () =>
  outbox.add({
    type: 'comment.leave-fork-group',
    explorationId: props.comment.explorationId,
    commentId: props.comment.id,
  });
const forkNow = () =>
  outbox.add({
    type: 'fork-now',
    explorationId: props.comment.explorationId,
    submissionId: newId(),
    forkId: props.comment.viewForkId,
    commentId: props.comment.id,
  });

function onEditorKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') void cancelEditing();
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void save();
}
</script>

<template>
  <div
    ref="card"
    class="comment-card"
    :data-comment-id="comment.id"
    :class="[
      shownType,
      comment.status,
      joinRole,
      {
        expanded,
        'body-expanded': bodyExpanded,
        'picked-to-join': pickedToJoin,
        'left-out': isDraft && !comment.selected,
      },
    ]"
    :style="expandedStyle ?? undefined"
  >
    <template v-if="editing">
      <textarea
        ref="editor"
        v-model="draftBody"
        rows="3"
        @keydown="onEditorKeydown"
        @paste="onEditorPaste"
        @dragover.prevent
        @drop.prevent="editedFiles.add(transferredFiles($event.dataTransfer))"
      />
      <FileDraftList
        class="attachments"
        :drafts="editedFiles.drafts.value"
        @remove="editedFiles.remove"
      />
      <div class="edit-actions">
        <div class="tools">
          <CommentTypePicker v-if="!grouped" v-model="editedType" :forkable="forkable" />
          <AttachButton @files="editedFiles.add" />
          <DictationButton :hint="comment.quote" @text="insertDictation" />
          <ExpandButton v-model="expanded" />
          <ListenButton :text="draftBody" />
        </div>
        <div class="final">
          <button type="button" @click="cancelEditing">Cancel</button>
          <button type="button" class="primary" :disabled="!canSave" @click="save">Save</button>
        </div>
      </div>
      <BoardColumnPicker
        v-if="editedType === 'fork' && !grouped"
        v-model="editedBoardChoice"
        :exploration-id="comment.explorationId"
        :parent-fork-id="parentForkId"
      />
      <NoteGroupPicker
        v-if="editedType === 'note'"
        v-model="editedNoteGroupId"
        :exploration-id="comment.explorationId"
      />
    </template>
    <template v-else>
      <div class="top">
        <input
          v-if="isDraft && joinRole === null"
          type="checkbox"
          class="select"
          :checked="comment.selected"
          aria-label="Include in Submit"
          :title="comment.selected ? 'Goes with the next Submit' : 'Left out of the next Submit'"
          @change="toggleSelected"
        />
        <div class="label">
          {{ typeLabels[shownType] }}
          <span v-if="isDraft && !comment.selected">· left out</span>
          <span v-if="comment.status === 'queued'">· queued</span>
          <span v-if="comment.status === 'submitted'">
            · {{ comment.type === 'note' ? 'saved' : 'sent' }}
          </span>
          <span v-if="offline && outbox.isPending(comment.id)" class="unsent">
            · not sent yet
          </span>
        </div>
        <button
          v-if="closable"
          type="button"
          class="icon-button"
          aria-label="Close"
          title="Close"
          @click.stop="emit('close')"
        >
          <MediaIcon name="close" />
        </button>
      </div>
      <button
        v-if="grouped || (showQuote && comment.quote !== '')"
        type="button"
        class="quote"
        title="Show in the text"
        @click.stop="emit('jump', comment)"
      >
        <span class="arrow" aria-hidden="true">↑</span>
        <span class="quoted">
          <LinkedText :text="comment.quote" :exploration-id="comment.explorationId" :link="false" />
        </span>
      </button>
      <BoardColumnPicker
        v-if="isDraft && comment.type === 'fork' && !grouped && joinRole === null"
        readonly
        :model-value="comment.boardColumnChoice"
        :exploration-id="comment.explorationId"
        :parent-fork-id="parentForkId"
      />
      <NoteGroupPicker
        v-if="isDraft && comment.type === 'note'"
        readonly
        :model-value="comment.noteGroupId"
        :exploration-id="comment.explorationId"
      />
      <div v-if="comment.draftedByForkId" class="drafted-by muted">
        <span>
          Drafted by the fork:
          <LinkedText :text="comment.draftedByForkId" :exploration-id="comment.explorationId" />
        </span>
        <CopyableId label="ID" :id="comment.id" @click.stop />
      </div>
      <!-- eslint-disable-next-line vue/no-v-html -->
      <div ref="bodyElement" class="body" @click="armChipOf" v-html="bodyHtml" />
      <FileLinks :files="savedFiles" />
      <div v-if="joinRole === 'start'" class="actions">
        <span class="join-hint">Pick the comments to join</span>
        <button type="button" @click="stopJoining">Cancel</button>
        <button type="button" class="primary" @click="confirmJoining(comment)">Confirm</button>
      </div>
      <label v-else-if="joinRole === 'pickable'" class="actions pick">
        <input type="checkbox" :checked="pickedToJoin" @change="togglePicked(comment.id)" />
        Join into one fork
      </label>
      <div v-else-if="(isDraft || bodyClipped || opensTo) && joinRole === null" class="actions">
        <button
          v-if="opensTo"
          type="button"
          class="to-answer"
          :aria-label="opensTo.label"
          :title="opensTo.title"
          @click.stop="open"
        >
          <MediaIcon name="to-answer" />
        </button>
        <ExpandButton v-if="bodyClipped || bodyExpanded" v-model="bodyExpanded" @click.stop />
        <template v-if="isDraft">
          <ListenButton :text="comment.body" />
          <button
            v-if="(comment.type !== 'note' || isGeneral) && !grouped && forkable"
            type="button"
            class="type-toggle fork"
            :aria-pressed="comment.type === 'fork'"
            :aria-label="comment.type === 'fork' ? 'Unfork' : 'Fork'"
            :title="comment.type === 'fork' ? 'Answer in this fork instead' : 'Start a new fork'"
            @click="toggleType('fork')"
          >
            <MediaIcon name="fork" />
          </button>
          <button
            v-if="isGeneral && !grouped"
            type="button"
            class="type-toggle note"
            :aria-pressed="comment.type === 'note'"
            aria-label="Save as note"
            :title="
              comment.type === 'note' ? 'Send it to Claude instead' : 'Save it as a note on Submit'
            "
            @click="toggleType('note')"
          >
            <MediaIcon name="note" />
          </button>
          <button
            v-if="joinable && !grouped"
            type="button"
            aria-label="Join"
            title="Join with other comments into one fork"
            @click="join"
          >
            <MediaIcon name="chain" />
          </button>
          <button
            v-if="grouped"
            type="button"
            aria-label="Unlink"
            title="Take it out of the group's fork"
            @click="leaveGroup"
          >
            <MediaIcon name="unchain" />
          </button>
          <button
            v-if="comment.type === 'fork' && !grouped"
            type="button"
            aria-label="Fork now"
            title="Start this fork without waiting for Submit"
            @click="forkNow"
          >
            <MediaIcon name="send" />
          </button>
          <button type="button" aria-label="Edit" title="Edit" @click="startEditing">
            <MediaIcon name="edit" />
          </button>
          <ConfirmButton label="Delete" danger title="Delete" @confirm="remove">
            <MediaIcon name="trash" /><span class="visually-hidden">Delete</span>
          </ConfirmButton>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.comment-card {
  margin-top: 0.4rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius);
  padding: 0.4rem 0.6rem;
  font-size: 0.85rem;
  transition: opacity 120ms linear;
}

.comment-card.dimmed {
  opacity: 0.4;
  pointer-events: none;
}

.comment-card.picked-to-join {
  outline: 2px solid var(--fork);
}

.pick {
  justify-content: flex-start;
  gap: 0.4rem;
  font-size: 0.8rem;
  cursor: pointer;
}

.join-hint {
  margin-right: auto;
  font-size: 0.75rem;
  color: var(--text-muted);
}

.comment-card.expanded {
  z-index: 7;
  display: flex;
  flex-direction: column;
  margin-top: 0;
  /* A phone keyboard can leave less room than the files and buttons need: the card scrolls
     instead, and its buttons stay at its foot, never over what lies below. */
  overflow-y: auto;
}

.comment-card.expanded > :not(.body, textarea) {
  flex: none;
}

/* Grows into the card's free space, but never shrinks below its rows: a phone keyboard scrolls the
   card rather than squashing the text. */
.comment-card.expanded > textarea {
  flex: 1 0 auto;
  resize: none;
}

.comment-card.body-expanded .body {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}

.comment-card.fork {
  border-left-color: var(--fork);
}

.comment-card.submitted {
  box-shadow: none;
  background: var(--surface-muted);
  color: var(--text-muted);
  padding: 0.2rem 0.5rem;
}

.comment-card.left-out {
  border-left-style: dashed;
}

.left-out .body,
.left-out .quote,
.left-out .drafted-by {
  opacity: 0.55;
}

.top {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
}

.top .select {
  margin: 0.1rem 0 0;
  accent-color: var(--accent);
}

/* Into the card's padding, so the label row stays about as tall as the label. */
.top .icon-button {
  margin: -0.3rem -0.5rem -0.3rem 0;
}

.label {
  flex: 1;
  font-size: 0.7rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--accent);
}

.label .unsent {
  color: var(--warning);
}

.fork .label {
  color: var(--fork);
}

.comment-card.note {
  border-left-color: var(--note);
}

.note .label {
  color: var(--note);
}

.submitted .label {
  color: var(--text-muted);
}

.drafted-by {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 0.6rem;
  margin: 0 0 0.25rem;
  font-size: 0.8em;
}

/* The words and the chip may be as narrow as the card, so the chip, whose width is a share of this
   box, is cut to the card, and so are its buttons when it is armed. Without it, the box was as wide
   as the whole chip and ran out of the card. */
.drafted-by > span {
  min-width: 0;
  max-width: 100%;
}

.quote {
  display: flex;
  gap: 0.35rem;
  width: 100%;
  margin: 0.1rem 0 0;
  padding: 0 0 0 0.5rem;
  border: none;
  border-left: 2px solid var(--border);
  border-radius: 0;
  background: none;
  color: var(--text-muted);
  font-size: inherit;
  text-align: left;
}

.quote .arrow {
  color: var(--accent);
}

.quote .quoted {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.body {
  margin: 0.1rem 0 0;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.submitted .body {
  -webkit-line-clamp: 1;
}

/* The buttons of a chip that was touched stand out of its line, so while there is one the text is
   not cut at its last line: the buttons would be cut with it. */
.body:has(.ref-armed) {
  display: block;
  overflow: visible;
}

.body :deep(> :first-child) {
  margin-top: 0;
}

.body :deep(> :last-child) {
  margin-bottom: 0;
}

.attachments {
  margin-top: 0.4rem;
}

/* The tools wrap on the left; Cancel and Save stay together on the first line. */
.edit-actions {
  display: flex;
  align-items: flex-start;
  gap: 0.3rem;
  margin-top: 0.35rem;
}

.edit-actions .tools {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem;
}

.edit-actions .final {
  display: flex;
  gap: 0.3rem;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 0.3rem;
  margin-top: 0.35rem;
}

.to-answer {
  margin-right: auto;
}

.actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.1rem 0.5rem;
  font-size: 0.75rem;
}

.type-toggle.fork[aria-pressed='true'] {
  border-color: var(--fork);
  background: var(--fork-soft);
  color: var(--fork);
}

.type-toggle.note[aria-pressed='true'] {
  border-color: var(--note);
  background: var(--note-soft);
  color: var(--note);
}

@media (pointer: coarse) {
  .actions button {
    padding: 0.1rem 0.8rem;
    font-size: 0.875rem;
  }
}
</style>
