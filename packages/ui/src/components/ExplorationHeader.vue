<script setup lang="ts">
import type { Fork } from '@shared/types';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api';
import { useCopied } from '../composables/useCopied';
import { useLayout, type LayoutPage } from '../composables/useLayout';
import { useMenu } from '../composables/useMenu';
import { forkLineage, forkTitle } from '../lib/conversation';
import type { ForkPageView } from '../lib/fork-page-view';
import { awaitsAnswer } from '../lib/read-state';
import { vTitleWhenClipped } from '../lib/title-when-clipped';
import type { ExplorationState } from '../stores/exploration';
import ConfirmButton from './ConfirmButton.vue';
import MediaIcon from './MediaIcon.vue';
import OutboxFailures from './OutboxFailures.vue';
import SessionStatusBar from './SessionStatusBar.vue';
import ThemeSwitch from './ThemeSwitch.vue';
import { notOffline, offline } from '../lib/online';

// With a fork, the title is the fork's, under the path to it: the chat, then the forks above it.
// Beside the main column, as `side`, the status and theme stay with the main column's header.
// On a fork's page, `view` is the part shown, which the Brief toggle changes.
const props = defineProps<{
  state: ExplorationState;
  page: Exclude<LayoutPage, 'chats'>;
  fork?: Fork;
  side?: boolean;
  view?: ForkPageView;
}>();

const { chatsColumn, mapColumn } = useLayout();
// A page shown in a column of its own needs no link, nor Notes next to the map's own: the fork's
// page and the settings, which open in its place, have the map beside them. Chat is the chat's map.
const links = computed(() => {
  const chat = `/e/${props.state.explorationId}`;
  const mapUrl = props.fork ? `${chat}/map?from=${props.fork.id}` : `${chat}/map`;
  return [
    mapColumn.value ? null : { label: 'Chat', to: props.page === 'map' ? null : mapUrl },
    (props.page === 'fork' || props.page === 'settings') && mapColumn.value
      ? null
      : { label: 'Notes', to: props.page === 'notes' ? null : `${chat}/notes` },
  ].filter((link) => link !== null);
});

const router = useRouter();
const route = useRoute();
// One button flips the page between its two parts; it names the part it shows next.
const otherView = computed<ForkPageView>(() => (props.view === 'thread' ? 'brief' : 'thread'));
const toggleLabel = computed(() =>
  otherView.value === 'thread' ? 'Show the Thread' : 'Show the Brief',
);
const toggleView = () =>
  router.replace({ path: route.path, query: { ...route.query, view: otherView.value } });
const onSettings = computed(() => props.page === 'settings');
const pageUrl = computed(() => {
  const chat = `/e/${props.state.explorationId}`;
  return props.fork ? `${chat}/f/${props.fork.id}` : chat;
});
// Settings open as a page of their own; the same button goes back to where they were opened. On a
// fork's page the button sits with the fork's actions; elsewhere, in the bar above.
function toggleSettings() {
  if (!onSettings.value) return router.push(`${pageUrl.value}/settings`);
  if (window.history.state?.back) return router.back();
  return router.push(pageUrl.value);
}
const forkRun = computed(() => (props.fork ? props.state.forkRuns.get(props.fork.id) : undefined));
// A fork the runner answers shows its own state; a fork the terminal holds shows the terminal
// session's.
const runnerFork = computed(() => {
  const run = forkRun.value;
  if (!props.fork || !run || run.heldByTerminal) return undefined;
  return {
    status: run.status,
    awaitingAnswer: awaitsAnswer(props.fork, props.state.messages, run),
  };
});

// The header is one row: the name, with the path to it, on the left, and the fork's buttons on the
// right. From the right: the fork's actions, then the Brief toggle, then the `pinned-actions` slot
// (scrolling to the bottom), which belongs to the Thread. In a narrow column the actions, copying
// the fork's ID included, sit in one menu; a wide one has room for them as buttons. The `actions`
// slot gets `inMenu` to draw its items for either place, and `close`, for items that should shut
// the menu once picked. Focus goes to the first item on opening and back to the button on closing,
// so the menu works from the keyboard.
const {
  open: actionsOpen,
  close: closeActions,
  closeOnEscapeKey: closeActionsOnEscape,
  moveFocus,
  closeOnFocusOut: closeActionsOnFocusOut,
} = useMenu('actionsRoot', 'actionsButton', 'actionsMenu');

const { copied, copy } = useCopied();
const copyIdLabel = computed(() => (copied.value ? 'Copied' : `Copy ID ${props.fork?.id ?? ''}`));

const narrowBelowPx = 600;
const headerElement = ref<HTMLElement | null>(null);
const headerWidth = ref(0);
const resizeObserver = new ResizeObserver(([entry]) => {
  headerWidth.value = entry?.contentRect.width ?? 0;
});
onMounted(() => {
  if (!headerElement.value) return;
  headerWidth.value = headerElement.value.clientWidth;
  resizeObserver.observe(headerElement.value);
});
onBeforeUnmount(() => resizeObserver.disconnect());
const actionsInMenu = computed(() => headerWidth.value < narrowBelowPx);
// A menu left open while the column widens would pop open again once it narrows.
watch(actionsInMenu, (inMenu) => {
  if (!inMenu) actionsOpen.value = false;
});

const chatTitle = computed(() => props.state.exploration?.title || 'Untitled chat');
const forksBetween = computed(() =>
  props.fork ? forkLineage(props.fork, props.state.forks).slice(1, -1) : [],
);
</script>

<template>
  <header ref="headerElement" class="exploration-header">
    <div class="bar">
      <nav class="links">
        <RouterLink
          v-if="!chatsColumn"
          to="/"
          class="home icon-button"
          aria-label="Chats"
          title="Chats"
        >
          <MediaIcon name="home" />
        </RouterLink>
        <template v-for="link in links" :key="link.label">
          <RouterLink v-if="link.to" :to="link.to">{{ link.label }}</RouterLink>
          <span v-else>{{ link.label }}</span>
        </template>
      </nav>
      <div v-if="!side" class="controls">
        <SessionStatusBar
          v-if="page !== 'map'"
          :run="runnerFork"
          :status="state.sessionStatus"
          :connected="state.connected"
          :exploration-id="state.explorationId"
        />
        <button
          v-if="state.exploration && !fork"
          type="button"
          class="icon-button"
          :aria-pressed="onSettings"
          aria-label="Chat settings"
          title="Chat settings"
          @click="toggleSettings"
        >
          <MediaIcon name="settings" />
        </button>
        <ThemeSwitch />
      </div>
    </div>
    <template v-if="state.exploration">
      <div class="title-row">
        <div class="title-column">
          <p v-if="fork" class="fork-path">
            <RouterLink
              v-if="fork.parentForkId"
              :to="`/e/${state.explorationId}`"
              :title="chatTitle"
            >
              {{ chatTitle }}
            </RouterLink>
            <span v-else :title="chatTitle">{{ chatTitle }}</span>
            <span class="separator">/</span>
            <template v-for="ancestor in forksBetween" :key="ancestor.id">
              <RouterLink
                :to="`/e/${state.explorationId}/f/${ancestor.id}`"
                :title="forkTitle(ancestor)"
              >
                {{ forkTitle(ancestor) }}
              </RouterLink>
              <span class="separator">/</span>
            </template>
          </p>
          <div class="title-group">
            <h1 v-title-when-clipped class="title" :class="{ 'fork-title': fork }">
              {{ fork ? forkTitle(fork) : chatTitle }}
            </h1>
            <slot name="title-badge" />
          </div>
        </div>
        <div v-if="fork" class="title-actions">
          <slot v-if="view !== 'brief'" name="pinned-actions" />
          <button
            v-if="view"
            type="button"
            class="icon-button view-toggle"
            :aria-label="toggleLabel"
            :title="toggleLabel"
            @click="toggleView"
          >
            <MediaIcon :name="otherView" />
          </button>
          <template v-if="!actionsInMenu">
            <button
              type="button"
              class="icon-button copy-id"
              :aria-label="copyIdLabel"
              :title="copyIdLabel"
              @click="copy({ plain: fork.id })"
            >
              <MediaIcon :name="copied ? 'check' : 'copy'" />
            </button>
            <slot name="actions" :close="() => {}" :in-menu="false" />
            <button
              type="button"
              class="icon-button"
              :aria-pressed="onSettings"
              aria-label="Chat settings"
              title="Chat settings"
              @click="toggleSettings"
            >
              <MediaIcon name="settings" />
            </button>
          </template>
          <div
            v-else
            ref="actionsRoot"
            class="fork-actions"
            @keydown.escape="closeActionsOnEscape"
            @focusout="closeActionsOnFocusOut"
          >
            <button
              ref="actionsButton"
              type="button"
              class="icon-button"
              aria-haspopup="menu"
              :aria-expanded="actionsOpen"
              aria-label="Fork actions"
              title="Fork actions"
              @click="actionsOpen = !actionsOpen"
            >
              <MediaIcon name="more" />
            </button>
            <div
              v-if="actionsOpen"
              ref="actionsMenu"
              class="drop-down-menu"
              role="menu"
              aria-label="Fork actions"
              @keydown.down.prevent="moveFocus(1)"
              @keydown.up.prevent="moveFocus(-1)"
            >
              <button
                type="button"
                role="menuitem"
                class="fork-id"
                :title="copied ? 'Copied' : 'Copy the fork ID'"
                @click="copy({ plain: fork.id })"
              >
                <MediaIcon :name="copied ? 'check' : 'copy'" />
                <span>
                  {{ copied ? 'Copied' : 'Copy ID' }}
                  <code>{{ fork.id }}</code>
                </span>
              </button>
              <slot name="actions" :close="closeActions" :in-menu="true" />
              <button
                type="button"
                role="menuitem"
                :title="onSettings ? 'Close chat settings' : 'Chat settings'"
                @click="(closeActions(), toggleSettings())"
              >
                <MediaIcon name="settings" />
                <span>{{ onSettings ? 'Close chat settings' : 'Chat settings' }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </template>
    <p v-if="state.exploration?.archivedAt" class="archived">
      Archived.
      <ConfirmButton
        label="Restore"
        :disabled="offline"
        :title="offline ? notOffline : undefined"
        @confirm="api.unarchive(state.explorationId)"
      />
    </p>
    <OutboxFailures :exploration-id="state.explorationId" />
    <slot />
  </header>
</template>

<style scoped>
.exploration-header {
  border-bottom: 1px solid var(--border);
  font-size: 0.875rem;
  padding: 0.6rem 0;
}

.bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.25rem 0.75rem;
}

.links {
  display: flex;
  flex: none;
  align-items: center;
  gap: 0.6rem;
}

@media (pointer: coarse) {
  .links {
    font-size: 1rem;
    gap: 0.2rem;
  }

  .links :deep(a:not(.icon-button)) {
    display: inline-flex;
    align-items: center;
    min-height: 2.5rem;
    padding: 0 0.25rem;
  }

  .links :deep(a:not(.icon-button):first-child) {
    padding-left: 0;
  }
}

.controls {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
  margin-left: auto;
}

/* Tighter on a phone, so the state keeps room for its word on the one line. */
@media (pointer: coarse) {
  .bar {
    gap: 0.25rem 0.5rem;
  }

  .controls {
    gap: 0.4rem;
  }
}

.archived {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.4rem 0 0;
  color: var(--warning);
}

.fork-path {
  display: flex;
  align-items: baseline;
  gap: 0.25rem;
  min-width: 0;
  margin: 0 0 0.1rem;
  font-size: 0.75rem;
  color: var(--text-muted);
}

/* The chat and the forks above are cut short, so only the fork shown has its whole name; the
   full name shows on hover. */
.fork-path a,
.fork-path span:not(.separator) {
  min-width: 0;
  max-width: 10rem;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: inherit;
}

.separator {
  flex: none;
}

.title-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 0.4rem;
}

/* The name and the path to it form the left column, the fork's buttons the right one. */
.title-column {
  flex: 1;
  min-width: 0;
}

.fork-actions {
  position: relative;
  flex: none;
}

.drop-down-menu .fork-id code {
  display: block;
  font-size: 0.75rem;
  color: var(--text-muted);
}

.title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.6rem;
  margin: 0.2rem 0 0;
}

/* The badge sits right after the title, and a long title wraps beside it rather than pushing it
   onto a line of its own. */
.title-group {
  display: flex;
  align-items: center;
  gap: 0.15rem 0.5rem;
  flex: 1;
  min-width: 0;
}

.title {
  min-width: 0;
  margin: 0;
  font-size: inherit;
  font-weight: 600;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>
