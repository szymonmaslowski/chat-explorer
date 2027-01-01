<script setup lang="ts">
import {
  allowableAreas,
  allowAreaLabel,
  allowAreaNames,
  attachesCredential,
  type AutonomousArea,
  createdBy,
  describeAction,
  editedFields,
  isWaitingItem,
  targetOf,
  type ActionRequest,
  type BoardBefore,
  type RequestAction,
  type RequestItem,
} from '@shared/requests';
import type { Fork, MessageHead, Note, NoteGroup } from '@shared/types';
import { computed, reactive, ref, watch } from 'vue';
import { api } from '../api';
import { useAutosave } from '../composables/useAutosave';
import { notOffline, offline } from '../lib/online';
import { openExploration } from '../stores/exploration';
import { outbox } from '../stores/outbox';
import { withColumnNames } from '../lib/board-requests';
import { forkTitle } from '../lib/conversation';
import { branchPointLabel, decisionSummary, outcomeLabel } from '../lib/requests';
import ConfirmButton from './ConfirmButton.vue';
import LinkedText from './LinkedText.vue';
import RequestChangeView from './RequestChangeView.vue';
import RequestItemEditor from './RequestItemEditor.vue';

// A card of actions Claude asked for. Each waiting item can be unticked or edited; Approve and
// Reject decide the ticked ones, each on a second click, and the others keep waiting. A decided
// item is a read-only record.
const props = withDefaults(
  defineProps<{
    request: ActionRequest;
    explorationId: string;
    forks: Map<string, Fork>;
    noteGroups: Map<string, NoteGroup>;
    notes: Map<string, Note>;
    credentialNames: string[];
    messages?: Map<string, MessageHead>;
    bodies?: Map<string, string>;
  }>(),
  { messages: () => new Map(), bodies: () => new Map() },
);
const emit = defineEmits<{ decided: [request: ActionRequest] }>();

const waiting = computed(() => props.request.status === 'waiting');
const itemWaiting = (item: RequestItem) => isWaitingItem(props.request, item);
const selected = reactive(new Map<string, boolean>());
const drafts = reactive(new Map<string, RequestAction>());
const open = reactive(new Set<string>());
const reason = ref('');
const allow = reactive(new Set<AutonomousArea>());
const busy = ref(false);
const error = ref('');
// Why an item's creator was ticked along with it, by the item's id.
const alsoTicked = reactive(new Map<string, string>());

const copy = (action: RequestAction) => JSON.parse(JSON.stringify(action)) as RequestAction;

// Edits are saved as the card's draft through the outbox, like every write of the page: kept on
// the device until the daemon has them, sent in order, and shown again after a reload. A save
// from another device replaces what is shown, except what is being changed here: an item or the
// reason with the focus, a change not saved yet, or one still waiting in the outbox (the card
// then shows that one, as the outbox replays it over the daemon's copy).
const dirty = new Set<string>();
const reasonKey = ' reason';
const allowKey = ' allow';
let focused: string | null = null;
const focus = (key: string | null) => (focused = key);

function draftEntry(itemId: string) {
  return props.request.draft?.items.find((entry) => entry.id === itemId);
}

// Items added to the card while it is shown start as the saved draft has them, or else ticked
// and as Claude asked.
watch(
  () => props.request.items,
  (items) => {
    for (const item of items) {
      const saved = draftEntry(item.id);
      if (!selected.has(item.id)) selected.set(item.id, saved?.selected ?? true);
      if (!drafts.has(item.id)) drafts.set(item.id, copy(saved?.action ?? item.original));
    }
  },
  { immediate: true },
);
reason.value = props.request.draft?.reason ?? '';
for (const area of props.request.draft?.allowAreas ?? []) allow.add(area);

watch(
  () => props.request.draft,
  (draft) => {
    if (!draft) return;
    for (const entry of draft.items) {
      if (dirty.has(entry.id) || focused === entry.id) continue;
      selected.set(entry.id, entry.selected);
      drafts.set(entry.id, copy(entry.action));
    }
    if (!dirty.has(reasonKey) && focused !== reasonKey) reason.value = draft.reason;
    if (!dirty.has(allowKey)) {
      allow.clear();
      for (const area of draft.allowAreas) allow.add(area);
    }
  },
);

const currentDraft = () => ({
  items: props.request.items.filter(itemWaiting).map((item) => ({
    id: item.id,
    selected: selected.get(item.id) !== false,
    action: drafts.get(item.id) ?? item.original,
  })),
  reason: reason.value,
  allowAreas: [...allow],
});

function queueDraft() {
  if (!waiting.value) return;
  dirty.clear();
  outbox.add({
    type: 'request.draft',
    explorationId: props.explorationId,
    requestId: props.request.id,
    draft: currentDraft(),
  });
}

const autosave = useAutosave(queueDraft);

function changed(key: string) {
  dirty.add(key);
  autosave.changed();
}

// The waiting item of this card that creates the fork or group an item works on.
function creatorOf(item: RequestItem) {
  const target = targetOf(actionOf(item));
  if (!target) return undefined;
  return props.request.items.find(
    (each) =>
      each.id !== item.id && itemWaiting(each) && createdBy(each.original)?.id === target.id,
  );
}

// An item can't be approved without the item that creates what it works on, so ticking it ticks
// that one too.
const setSelected = (itemId: string, value: boolean) => {
  selected.set(itemId, value);
  changed(itemId);
  alsoTicked.delete(itemId);
  const item = props.request.items.find((each) => each.id === itemId);
  const creator = item && value ? creatorOf(item) : undefined;
  if (creator && selected.get(creator.id) === false) {
    selected.set(creator.id, true);
    changed(creator.id);
    alsoTicked.set(
      itemId,
      `Also ticked "${title(shown(creator), creator.before)}": it creates what this works on.`,
    );
  }
};
const setDraft = (itemId: string, action: RequestAction) => {
  drafts.set(itemId, action);
  changed(itemId);
};
const setAllowed = (area: AutonomousArea, value: boolean) => {
  if (value) allow.add(area);
  else allow.delete(area);
  changed(allowKey);
};
const onReasonInput = () => changed(reasonKey);

// Approve and Reject need the daemon: they are decisions, not drafts, so they never wait in the
// outbox.
const unreachable = computed(() => offline.value);

const tickedItems = computed(() =>
  props.request.items.filter((item) => itemWaiting(item) && selected.get(item.id) !== false),
);
const tickedCount = computed(() => tickedItems.value.length);
const actionOf = (item: RequestItem) => drafts.get(item.id) ?? item.original;
// A checkbox for each area of the card the Autonomous setting can cover and doesn't yet; it
// counts only while one of that area's items is ticked.
const alreadyAllowed = computed(() => props.forks.get(props.request.forkId)?.autonomous ?? []);
const offeredAreas = computed(() =>
  allowableAreas(props.request.items.filter(itemWaiting).map(actionOf)).filter(
    (area) => !alreadyAllowed.value.includes(area),
  ),
);
const tickedAreas = computed(() => new Set(allowableAreas(tickedItems.value.map(actionOf))));
const allowedNow = computed(() =>
  offeredAreas.value.filter((area) => allow.has(area) && tickedAreas.value.has(area)),
);
const allowedRecord = computed(() =>
  props.request.allowedAreas.map((area) => allowAreaNames[area]).join(', '),
);
// The reasons given for rejecting items, once each. A card decided whole has one, on the card.
const reasons = computed(() => {
  const ofItems = props.request.items.map((item) =>
    item.decidedAt == null ? null : (item.reason ?? null),
  );
  const decidedWhole = props.request.items.every((item) => item.decidedAt == null);
  return [...new Set(decidedWhole ? [props.request.reason] : ofItems)].filter(
    (reason): reason is string => !!reason,
  );
});
const editedNow = (item: RequestItem) => editedFields(item.original, drafts.get(item.id) ?? null);

const liveForks = computed(() =>
  [...props.forks.values()].filter((fork) => fork.archivedAt === null),
);

// Where each requested fork branches, in words: the fork, and the message it starts after. Once
// the fork is made, its own base message says it exactly.
function branchPoint(item: RequestItem) {
  const action = shown(item);
  if (action.kind !== 'fork') return null;
  const parentForkId = action.parentForkId ?? props.request.forkId;
  const created = item.outcome === 'done' ? props.forks.get(action.forkId) : undefined;
  const baseMessageId = created?.baseMessageId ?? action.baseMessageId ?? null;
  const base = baseMessageId ? props.messages.get(baseMessageId) : undefined;
  const after = base
    ? branchPointLabel(base, props.bodies)
    : (baseMessageId ??
      (parentForkId === props.request.forkId
        ? 'the answer to this request'
        : 'its newest message when you approve'));
  return { parentForkId, after };
}
const branchPoints = computed(
  () => new Map(props.request.items.map((item) => [item.id, branchPoint(item)])),
);

const otherForks = computed(() =>
  [...props.forks.values()].filter(
    (fork) => fork.id !== props.request.forkId && fork.archivedAt === null,
  ),
);

const columns = computed(
  () => openExploration(props.explorationId).exploration?.boardColumns ?? [],
);

// What an item does, naming groups, notes and columns by their names where the page knows them. A
// fork stays its id, which shows as a chip with the fork's title once the fork exists.
function line(action: RequestAction, before?: BoardBefore) {
  let text = describeAction(action);
  if (action.kind === 'board') text = withColumnNames(text, before, columns.value);
  for (const [id, group] of props.noteGroups) text = text.replace(`group ${id}`, `"${group.name}"`);
  for (const [id, note] of props.notes) {
    text = text.replace(`note ${id}`, `note "${note.topic ?? note.description.slice(0, 40)}"`);
  }
  return text;
}

// The same, as plain words, for a screen reader: forks by their titles.
function title(action: RequestAction, before?: BoardBefore) {
  let text = line(action, before);
  for (const [id, fork] of props.forks) text = text.replace(` ${id}`, ` "${forkTitle(fork)}"`);
  return text;
}

const shown = (item: RequestItem) => item.final ?? drafts.get(item.id) ?? item.original;

// Kinds the editor has no fields for. Board and note deletion items open on a read-only view of
// what they change instead; an archive has nothing more to show.
const notEditable: RequestAction['kind'][] = ['fork_archive', 'note_deletion', 'board'];
const editable = (item: RequestItem) => !notEditable.includes(item.original.kind);
const changeShown = (item: RequestItem) => {
  const action = shown(item);
  return action.kind === 'board' || action.kind === 'note_deletion' ? action : null;
};
const openable = (item: RequestItem) => editable(item) || changeShown(item) !== null;

function resultLink(item: RequestItem) {
  if (item.outcome !== 'done' || !item.resultId) return null;
  const action = shown(item);
  if (
    action.kind === 'fork' ||
    action.kind === 'fork_settings' ||
    action.kind === 'fork_archive' ||
    action.kind === 'message'
  ) {
    const forkId = action.forkId;
    return { to: `/e/${props.explorationId}/f/${forkId}`, label: 'Open the fork' };
  }
  if (
    action.kind === 'notes' ||
    action.kind === 'note_update' ||
    action.kind === 'note_group_change'
  ) {
    return { to: `/e/${props.explorationId}/notes#n-${item.resultId}`, label: 'Open the note' };
  }
  return null;
}

const originalValue = (action: RequestAction, field: string): string => {
  const source =
    action.kind === 'fork_settings'
      ? (action.changes as Record<string, unknown>)
      : action.kind === 'board'
        ? (action.input as unknown as Record<string, unknown>)
        : (action as unknown as Record<string, unknown>);
  const value = source[field];
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null);
};

async function decide(decision: 'approve' | 'reject') {
  busy.value = true;
  error.value = '';
  try {
    // The latest edits go first, through the outbox, so the draft never lags behind the decision.
    autosave.finish(queueDraft);
    await outbox.flush();
    if (outbox.isPending(props.request.id)) {
      throw new Error('The daemon could not be reached. Try again when it is back.');
    }
    // Only the ticked items, by id: an item another device decided meanwhile refuses the whole
    // decision, and the others keep waiting.
    const request = await api.decideRequest(props.request.id, {
      decision,
      items: tickedItems.value.map((item) => ({
        id: item.id,
        selected: true,
        action: drafts.get(item.id) ?? item.original,
      })),
      ...(decision === 'approve'
        ? allowedNow.value.length > 0 && { allowAreas: allowedNow.value }
        : { reason: reason.value.trim() || null }),
    });
    // What is left waiting starts ticked again, without the reason or the areas just used.
    for (const item of request.items) if (isWaitingItem(request, item)) selected.set(item.id, true);
    alsoTicked.clear();
    if (decision === 'reject') reason.value = '';
    else allow.clear();
    dirty.clear();
    emit('decided', request);
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section
    :id="`r-${request.id}`"
    class="request-card"
    :class="{ waiting, rejected: request.status === 'rejected' }"
    :aria-label="waiting ? 'Requests waiting for you' : 'Requests'"
  >
    <header>
      <span class="label">{{
        request.requestedBy === 'terminal' ? 'Requests (terminal)' : 'Requests'
      }}</span>
      <span class="summary">{{ decisionSummary(request) }}</span>
    </header>
    <ul>
      <li
        v-for="item in request.items"
        :key="item.id"
        class="item"
        :class="[item.outcome, { left: itemWaiting(item) && selected.get(item.id) === false }]"
        @focusin="focus(item.id)"
        @focusout="focus(null)"
      >
        <div class="line">
          <input
            v-if="itemWaiting(item)"
            type="checkbox"
            :checked="selected.get(item.id) !== false"
            :aria-label="`Approve: ${title(shown(item), item.before)}`"
            @change="setSelected(item.id, ($event.target as HTMLInputElement).checked)"
          />
          <span class="what">
            <LinkedText :text="line(shown(item), item.before)" :exploration-id="explorationId" />
          </span>
          <span v-if="itemWaiting(item) && editedNow(item).length > 0" class="edited">edited</span>
          <button
            v-if="itemWaiting(item) && openable(item)"
            type="button"
            class="expand"
            :aria-expanded="open.has(item.id)"
            :aria-label="
              open.has(item.id)
                ? 'Hide the details'
                : editable(item)
                  ? 'Show and edit the details'
                  : 'Show the details'
            "
            @click="open.has(item.id) ? open.delete(item.id) : open.add(item.id)"
          >
            {{ open.has(item.id) ? '▾' : '▸' }}
          </button>
        </div>
        <p v-if="branchPoints.get(item.id)" class="branch-point">
          Branches from
          <LinkedText
            :text="branchPoints.get(item.id)!.parentForkId"
            :exploration-id="explorationId"
          />, after {{ branchPoints.get(item.id)!.after }}
        </p>
        <p v-if="itemWaiting(item) && alsoTicked.has(item.id)" class="note" role="status">
          {{ alsoTicked.get(item.id) }}
        </p>
        <p v-if="attachesCredential(shown(item))" class="warning">
          Attaches a credential: the fork can read it and use it on the hosts it may reach.
        </p>
        <!-- A decided board item keeps its before and after; a deleted note is gone. -->
        <RequestChangeView
          v-if="
            changeShown(item) &&
            (itemWaiting(item) ? open.has(item.id) : changeShown(item)!.kind === 'board')
          "
          :action="changeShown(item)!"
          :before="item.before"
          :exploration-id="explorationId"
          :forks="forks"
          :columns="columns"
          :notes="notes"
          :note-groups="noteGroups"
          :live="itemWaiting(item)"
        />
        <RequestItemEditor
          v-else-if="itemWaiting(item) && open.has(item.id) && editable(item)"
          :action="drafts.get(item.id) ?? item.original"
          :forks="otherForks"
          :branch-forks="liveForks"
          :requester-fork-id="request.forkId"
          :messages="messages"
          :bodies="bodies"
          :note-groups="[...noteGroups.values()]"
          :credential-names="credentialNames"
          @update="setDraft(item.id, $event)"
        />
        <template v-if="!itemWaiting(item)">
          <p class="outcome">
            <LinkedText
              :text="outcomeLabel(item, request.deferred)"
              :exploration-id="explorationId"
            />
            <RouterLink v-if="resultLink(item)" :to="resultLink(item)!.to">{{
              resultLink(item)!.label
            }}</RouterLink>
          </p>
          <ul v-if="editedFields(item.original, item.final).length > 0" class="edits">
            <li v-for="field in editedFields(item.original, item.final)" :key="field">
              Edited {{ field }}. Claude asked for:
              <q
                ><LinkedText
                  :text="originalValue(item.original, field)"
                  :exploration-id="explorationId"
              /></q>
            </li>
          </ul>
        </template>
      </li>
    </ul>
    <p v-for="each in reasons" :key="each" class="reason">
      Reason: <LinkedText :text="each" :exploration-id="explorationId" />
    </p>
    <p v-if="request.allowedAreas.length > 0" class="reason">
      With this approval you allowed without asking in this fork:
      {{ allowedRecord }}.
    </p>
    <fieldset v-if="waiting && offeredAreas.length > 0" class="allow">
      <label v-for="area in offeredAreas" :key="area" :class="{ off: !tickedAreas.has(area) }">
        <input
          type="checkbox"
          :checked="allow.has(area)"
          :disabled="!tickedAreas.has(area)"
          @change="setAllowed(area, ($event.target as HTMLInputElement).checked)"
        />
        {{ allowAreaLabel(area) }}
        <span v-if="area === 'forks'" class="muted">
          (new forks up to the runner's limit per hour)</span
        >
      </label>
      <p v-if="allowedNow.length > 0" class="warning">
        Applies when you approve. A fork that reads hostile content, such as a web page or a README,
        could then act without you in these areas.
      </p>
    </fieldset>
    <div v-if="waiting" class="actions">
      <input
        v-model="reason"
        class="reason-input"
        placeholder="Reason for rejecting (optional)"
        aria-label="Reason for rejecting"
        @input="onReasonInput"
        @focus="focus(reasonKey)"
        @blur="focus(null)"
      />
      <ConfirmButton
        :label="`Reject ${tickedCount}`"
        armed-label="Sure?"
        danger
        :disabled="busy || unreachable || tickedCount === 0"
        :title="unreachable ? notOffline : undefined"
        @confirm="decide('reject')"
      />
      <ConfirmButton
        :label="`Approve ${tickedCount}`"
        armed-label="Sure?"
        class="primary"
        :disabled="busy || unreachable || tickedCount === 0"
        :title="unreachable ? notOffline : undefined"
        @confirm="decide('approve')"
      />
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="waiting && unreachable" class="offline-note" role="status">
      Approve and Reject wait for the connection to the daemon. Your edits are kept and sent when it
      is back.
    </p>
  </section>
</template>

<style scoped>
.request-card {
  margin: 0.75rem 0;
  padding: 0.6rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  font-size: 0.9rem;
  scroll-margin-top: 6rem;
}

.request-card.waiting {
  border: 2px solid var(--caution);
  box-shadow: var(--shadow);
}

header {
  display: flex;
  gap: 0.6rem;
  align-items: baseline;
  margin-bottom: 0.4rem;
}

.label {
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--warning);
}

.summary {
  color: var(--text-muted);
  font-size: 0.8rem;
}

ul {
  list-style: none;
  margin: 0;
  padding: 0;
}

.item {
  padding: 0.3rem 0;
  border-top: 1px solid var(--border);
}

.item:first-child {
  border-top: none;
}

.line {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.what {
  flex: 1;
  /* A chip's title is cut to the card's width rather than stretching the card. */
  min-width: 0;
}

.left .what {
  opacity: 0.55;
}

.rejected .what,
.item.rejected .what {
  text-decoration: line-through;
}

.edited {
  font-size: 0.7rem;
  color: var(--accent);
}

.expand {
  padding: 0 0.4rem;
  border: none;
  background: none;
}

.note {
  margin: 0.2rem 0 0 1.6rem;
  color: var(--text-muted);
  font-size: 0.8rem;
}

.warning {
  margin: 0.2rem 0 0 1.6rem;
  color: var(--danger);
  font-size: 0.8rem;
}

.outcome {
  margin: 0.15rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.item.done .outcome {
  color: var(--success);
}

.item.failed .outcome {
  color: var(--danger);
}

.outcome a {
  margin-left: 0.4rem;
}

.edits {
  margin: 0.15rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.reason {
  margin: 0.4rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-top: 0.5rem;
}

.allow {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin: 0.5rem 0 0;
  padding: 0;
  border: none;
  font-size: 0.85rem;
}

.allow label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.allow .off {
  opacity: 0.55;
}

.allow .warning {
  margin: 0;
}

.branch-point {
  margin: 0.2rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.offline-note {
  margin: 0.4rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.reason-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 0.85rem;
}

.error {
  color: var(--danger);
  margin: 0.4rem 0 0;
}
</style>
