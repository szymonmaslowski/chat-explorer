<script setup lang="ts">
import type { Fork } from '@shared/types';
import { stratify, tree } from 'd3-hierarchy';
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue';
import { api, ApiError } from '../api';
import AttentionDot from '../components/AttentionDot.vue';
import BoardCard from '../components/BoardCard.vue';
import ForkBoard from '../components/ForkBoard.vue';
import MapToolbar from '../components/MapToolbar.vue';
import {
  archivedForkIds,
  graphForkIds,
  readArchivedOnly,
  readMapView,
  readWorkingOnly,
  storeArchivedOnly,
  storeMapView,
  storeWorkingOnly,
  workingForkIds,
  type MapView,
} from '../lib/board';
import ExplorationHeader from '../components/ExplorationHeader.vue';
import { useActiveFactoryRuns } from '../composables/useActiveFactoryRuns';
import { forkLineage, forkTitle } from '../lib/conversation';
import { awaitsAnswer, strongestAttention } from '../lib/read-state';
import { openExploration } from '../stores/exploration';
import { explorationIndex } from '../stores/exploration-index';
import { offline } from '../lib/online';

const props = defineProps<{ explorationId: string; currentForkId?: string; side?: boolean }>();

// Narrow enough that the main fork and its children fit side by side on a phone.
const boxWidth = 160;
const boxHeight = 98;
const depthGap = 32;
const toggleSize = 20;
const chipHeight = 20;
// How far the collapse button reaches into its box, from the top left corner.
const toggleOverlap = 10;
const siblingGap = 14;
const padding = 16;

const state = computed(() => openExploration(props.explorationId));
const archivedForks = computed(() => archivedForkIds(state.value.forks));
// Only the archived forks, with the live forks above them. Shown from the start when the map opens
// from an archived fork, so it is not missing, unless this device chose otherwise.
const chosenArchivedOnly = ref<boolean | null>(readArchivedOnly(props.explorationId) ? true : null);
const showArchived = computed({
  get: () =>
    chosenArchivedOnly.value ??
    (props.currentForkId !== undefined && archivedForks.value.has(props.currentForkId)),
  set: (shown) => {
    chosenArchivedOnly.value = shown;
    storeArchivedOnly(props.explorationId, shown);
  },
});

const workingOnly = ref(readWorkingOnly(props.explorationId));
function chooseWorkingOnly(shown: boolean) {
  workingOnly.value = shown;
  storeWorkingOnly(props.explorationId, shown);
}
const factoryForkIds = useActiveFactoryRuns(
  () => props.explorationId,
  () => state.value.connected,
);
const workingForks = computed(() =>
  workingForkIds({ ...state.value, factoryForkIds: factoryForkIds.value }),
);

// The board's column names stick just under the map's own header, which grows when its title
// wraps. The map's own: beside a fork, the fork's header is on the page too.
const page = useTemplateRef<HTMLElement>('page');
let headerObserver: ResizeObserver | null = null;
onMounted(() => {
  const header = page.value?.querySelector<HTMLElement>(':scope > .top');
  if (!header) return;
  headerObserver = new ResizeObserver(() =>
    page.value?.style.setProperty('--map-header-height', `${header.offsetHeight}px`),
  );
  headerObserver.observe(header);
});
onBeforeUnmount(() => headerObserver?.disconnect());

const view = ref<MapView>(readMapView(props.explorationId));
function chooseView(chosen: MapView) {
  view.value = chosen;
  storeMapView(props.explorationId, chosen);
}

// The forks on the way to the open fork stay on the map even when collapsed, so it is not missing.
const revealedForks = computed(() => {
  const current = props.currentForkId ? state.value.forks.get(props.currentForkId) : undefined;
  return new Set(current ? forkLineage(current, state.value.forks).map((fork) => fork.id) : []);
});

const error = ref('');

async function change(request: Promise<unknown>) {
  error.value = '';
  try {
    await request;
  } catch (failure) {
    error.value = failure instanceof ApiError ? failure.message : 'Something went wrong.';
  }
}

const collapse = (fork: Fork) => change(api.collapseFork(fork.id));
const expandChildren = (fork: Fork) => change(api.expandCollapsedChildren(fork.id));

const forkUrl = (fork: Fork) =>
  fork.parentForkId ? `/e/${props.explorationId}/f/${fork.id}` : `/e/${props.explorationId}`;

const layout = computed(() => {
  const shownIds = graphForkIds(state.value.forks, showArchived.value);
  const shownForks = [...state.value.forks.values()].filter((fork) => shownIds.has(fork.id));
  const childrenOf = new Map<string | null, Fork[]>();
  for (const fork of shownForks) {
    childrenOf.set(fork.parentForkId, [...(childrenOf.get(fork.parentForkId) ?? []), fork]);
  }
  const subtree = (fork: Fork): Fork[] => [
    fork,
    ...(childrenOf.get(fork.id) ?? []).flatMap(subtree),
  ];
  const forks: Fork[] = [];
  const hiddenBelow = new Map<string, Fork[]>();
  const visit = (fork: Fork) => {
    forks.push(fork);
    for (const child of childrenOf.get(fork.id) ?? []) {
      if (!child.collapsed || revealedForks.value.has(child.id)) visit(child);
      else hiddenBelow.set(fork.id, [...(hiddenBelow.get(fork.id) ?? []), ...subtree(child)]);
    }
  };
  for (const root of childrenOf.get(null) ?? []) visit(root);
  if (forks.length === 0) return null;
  const bookmarkCounts = new Map<string, number>();
  for (const bookmark of state.value.bookmarks.values()) {
    bookmarkCounts.set(bookmark.forkId, (bookmarkCounts.get(bookmark.forkId) ?? 0) + 1);
  }
  const root = stratify<Fork>()
    .id((fork) => fork.id)
    .parentId((fork) => fork.parentForkId)(forks);
  tree<Fork>().nodeSize([boxHeight + siblingGap, boxWidth + depthGap])(root);
  const nodes = root.descendants();
  const minBreadth = Math.min(...nodes.map((node) => node.x ?? 0));
  const position = (breadth = 0, depth = 0) => ({
    left: depth + padding,
    top: breadth - minBreadth + padding,
  });
  const messageCounts = new Map<string, number>();
  for (const message of state.value.messages.values()) {
    messageCounts.set(message.forkId, (messageCounts.get(message.forkId) ?? 0) + 1);
  }
  const attention = explorationIndex(state.value).attentionByFork.value;
  const awaiting = (fork: Fork) =>
    awaitsAnswer(fork, state.value.messages, state.value.forkRuns.get(fork.id));
  const boxes = nodes.map((node) => {
    const fork = node.data;
    const hidden = hiddenBelow.get(fork.id) ?? [];
    return {
      fork,
      ...position(node.x, node.y),
      messageCount: messageCounts.get(fork.id) ?? 0,
      bookmarkCount: bookmarkCounts.get(fork.id) ?? 0,
      awaitingAnswer: awaiting(fork),
      attention: attention.get(fork.id),
      archived: archivedForks.value.has(fork.id),
      hidden: {
        count: hidden.length,
        attention: strongestAttention(hidden.map((each) => attention.get(each.id))),
        awaitingAnswer: hidden.some(awaiting),
      },
    };
  });
  const edges = root.links().map(({ source, target }) => {
    const from = position(source.x, source.y);
    const to = position(target.x, target.y);
    const startX = from.left + boxWidth;
    const startY = from.top + boxHeight / 2;
    const endX = to.left;
    const endY = to.top + boxHeight / 2;
    const middleX = (startX + endX) / 2;
    return {
      id: target.data.id,
      path: `M ${startX} ${startY} C ${middleX} ${startY}, ${middleX} ${endY}, ${endX} ${endY}`,
    };
  });
  return {
    boxes,
    edges,
    boxHeight,
    width:
      Math.max(...boxes.map((box) => box.left + (box.hidden.count > 0 ? depthGap : 0))) +
      boxWidth +
      padding,
    height: Math.max(...boxes.map((box) => box.top)) + boxHeight + padding,
  };
});
</script>

<template>
  <div ref="page" class="map-page" :class="{ 'in-column': side }">
    <ExplorationHeader
      :state="state"
      page="map"
      :side="side"
      class="top"
      :class="{ 'in-column': side }"
    />

    <MapToolbar
      :view="view"
      :archived-only="showArchived"
      :archived-count="archivedForks.size"
      :working-only="workingOnly"
      :working-count="workingForks.size"
      @view="chooseView"
      @archived="showArchived = $event"
      @working="chooseWorkingOnly"
    />

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="state.status === 'loading'" class="muted">Loading…</p>
    <p v-else-if="state.status !== 'ready'" class="muted">This chat is not available.</p>

    <ForkBoard
      v-else-if="view === 'board'"
      :exploration-id="explorationId"
      :current-fork-id="currentForkId"
      :archived-only="showArchived"
      :working-ids="workingOnly ? workingForks : null"
    />

    <div v-else-if="layout" class="canvas-scroll">
      <div class="canvas" :style="{ width: `${layout.width}px`, height: `${layout.height}px` }">
        <svg :width="layout.width" :height="layout.height" class="edges">
          <path v-for="edge in layout.edges" :key="edge.id" :d="edge.path" />
        </svg>
        <BoardCard
          v-for="box in layout.boxes"
          :key="box.fork.id"
          class="fork-box"
          :fork="box.fork"
          :url="forkUrl(box.fork)"
          :message-count="box.messageCount"
          :bookmark-count="box.bookmarkCount"
          :awaiting-answer="box.awaitingAnswer"
          :attention="box.attention"
          :archived="box.archived"
          :current="box.fork.id === currentForkId"
          :movable="false"
          :columns="[]"
          :can-move-up="false"
          :can-move-down="false"
          @archive="change(api.archiveFork(box.fork.id))"
          :style="{
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${boxWidth}px`,
            height: `${layout.boxHeight}px`,
          }"
        />
        <template v-for="box in layout.boxes" :key="`toggles-${box.fork.id}`">
          <button
            v-if="box.fork.parentForkId && !revealedForks.has(box.fork.id)"
            type="button"
            class="collapse-toggle"
            :aria-label="`Collapse ${forkTitle(box.fork)}`"
            title="Hide this fork and the forks below it from the map"
            :style="{
              left: `${box.left - toggleSize + toggleOverlap}px`,
              top: `${box.top - toggleSize + toggleOverlap}px`,
              width: `${toggleSize}px`,
              height: `${toggleSize}px`,
            }"
            :disabled="offline"
            @click="collapse(box.fork)"
          >
            −
          </button>
          <button
            v-if="box.hidden.count > 0"
            type="button"
            class="hidden-chip"
            :class="{ awaiting: box.hidden.awaitingAnswer }"
            :aria-label="`Show ${box.hidden.count} collapsed fork${box.hidden.count === 1 ? '' : 's'}`"
            title="Show the collapsed forks below"
            :style="{
              left: `${box.left + boxWidth - chipHeight / 2}px`,
              top: `${box.top + (layout.boxHeight - chipHeight) / 2}px`,
              height: `${chipHeight}px`,
            }"
            :disabled="offline"
            @click="expandChildren(box.fork)"
          >
            +{{ box.hidden.count }}
            <AttentionDot v-if="box.hidden.attention" :attention="box.hidden.attention" />
          </button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.map-page {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  padding: 0 1rem;
  --board-names-top: calc(var(--banner-height, 0px) + var(--map-header-height, 0px));
}

.map-page.in-column {
  --board-names-top: var(--map-header-height, 0px);
}

.top {
  position: sticky;
  top: var(--banner-height, 0px);
  z-index: 6;
  margin-bottom: 1rem;
  background: var(--background);
}

/* Beside a fork, the map's column scrolls by itself and already starts under the banner. */
.top.in-column {
  top: 0;
}

/* Down to the bottom of the screen, so a swipe anywhere below a short map scrolls it sideways. */
.canvas-scroll {
  flex: 1;
  overflow-x: auto;
  padding-bottom: 2rem;
}

.canvas {
  position: relative;
  margin: 0 auto;
}

.edges {
  position: absolute;
  inset: 0;
}

.edges path {
  fill: none;
  stroke: var(--border);
  stroke-width: 2;
}

.canvas .fork-box {
  position: absolute;
}

.collapse-toggle,
.hidden-chip {
  position: absolute;
  min-width: 0;
  min-height: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-muted);
  font-size: 0.75rem;
  line-height: 1;
}

.collapse-toggle {
  font-size: 0.8rem;
}

/* A bigger target than the small circle, reaching only the box's corner padding. */
.collapse-toggle::before {
  content: '';
  position: absolute;
  inset: -5px;
}

.collapse-toggle:hover,
.hidden-chip:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.hidden-chip {
  padding: 0 0.45rem;
  font-weight: 600;
}

.hidden-chip.awaiting {
  color: var(--accent);
}

.error {
  color: var(--danger);
}
</style>
