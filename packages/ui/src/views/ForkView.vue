<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import type {
  Activity,
  ActivitySummary,
  Bookmark,
  Comment,
  Message,
  MessageHead,
} from '@shared/types';
import { useRoute, useRouter } from 'vue-router';
import BookmarkList from '../components/BookmarkList.vue';
import CommentLayer from '../components/CommentLayer.vue';
import ConfirmButton from '../components/ConfirmButton.vue';
import ExplorationHeader from '../components/ExplorationHeader.vue';
import ForkArchiveControl from '../components/ForkArchiveControl.vue';
import FactoryView from '../components/FactoryView.vue';
import ForkBriefView from '../components/ForkBriefView.vue';
import ForkTitleIcons from '../components/ForkTitleIcons.vue';
import ConversationMessage from '../components/ConversationMessage.vue';
import QueuedSubmissionCard from '../components/QueuedSubmissionCard.vue';
import RequestList from '../components/RequestList.vue';
import RequestBar from '../components/RequestBar.vue';
import ReplyBar from '../components/ReplyBar.vue';
import SubmitReview from '../components/SubmitReview.vue';
import SpeechPlayer from '../components/SpeechPlayer.vue';
import StepTranscript from '../components/StepTranscript.vue';
import AttentionDot from '../components/AttentionDot.vue';
import ForkRunStatus from '../components/ForkRunStatus.vue';
import BackgroundTasks from '../components/BackgroundTasks.vue';
import CodingRoomHint from '../components/CodingRoomHint.vue';
import MediaIcon from '../components/MediaIcon.vue';
import UpdateGroupLine from '../components/UpdateGroupLine.vue';
import { useAllInView } from '../composables/useAllInView';
import { useCommentTyping } from '../composables/useCommentTyping';
import { useLayout } from '../composables/useLayout';
import { useMediaQuery } from '../composables/useMediaQuery';
import { useMessageWindow } from '../composables/useMessageWindow';
import { useReadTracking } from '../composables/useReadTracking';
import {
  answeredPartLookup,
  sentMessageComment,
  forkableFrom,
  forkPath,
  forkTitle,
  mainFork,
} from '../lib/conversation';
import { scrollToAndFlash } from '../lib/flash';
import { splitConfirmLabel } from '../lib/split-confirm';
import { forkPageView } from '../lib/fork-page-view';
import { holdScroll } from '../lib/hold-scroll';
import {
  onPageScroll,
  pageScrollHeight,
  pageScroller,
  pageScrollTop,
  scrollAreaAttribute,
  scrollPageTo,
} from '../lib/page-scroll';
import { keepSameList, keepSameMap, noItems } from '../lib/stable';
import { awaitsAnswer, isUnread, waitsForOfflineRunner } from '../lib/read-state';
import { collapsedUpdateGroups } from '../lib/updates';
import { terminalNotListening } from '../lib/terminal-listening';
import {
  applyEvent,
  attemptKey,
  loadAttemptActivities,
  openExploration,
} from '../stores/exploration';
import { explorationIndex } from '../stores/exploration-index';
import { api } from '../api';
import { newId, outbox } from '../stores/outbox';
import { stopSpeech } from '../stores/speech';
import { offline } from '../lib/online';
import { endOfFork, isHandled, requestPlacement, waitingRequests } from '../lib/requests';
import type { ActionRequest } from '@shared/requests';

const props = defineProps<{ explorationId: string; forkId?: string }>();

const nearBottomPx = 200;

const route = useRoute();
const router = useRouter();
const view = computed(() => forkPageView(route.query));
const openFactory = () =>
  router.replace({ path: route.path, query: { ...route.query, view: 'factory' } });
const { mapColumn } = useLayout();
const commentLayer = ref<InstanceType<typeof CommentLayer> | null>(null);
// Narrower than the text and the comment rail together, comments list under their messages.
const compact = useMediaQuery('(max-width: 1080px), (hover: none)');
const commentTyping = useCommentTyping();
// On a phone the reply box gives its room to the comment being typed. Without its marker, the
// rest of the page counts on no dock.
const dockHidden = computed(() => compact.value && commentTyping.value);
const state = computed(() => openExploration(props.explorationId));
const fork = computed(() =>
  props.forkId ? (state.value.forks.get(props.forkId) ?? null) : mainFork(state.value.forks),
);
const archived = computed(() => (fork.value?.archivedAt ?? null) !== null);
// The Thread's reply box sits under the scroll area, so it shows only when the area holds the
// Thread.
const threadShown = computed(
  () => state.value.status === 'ready' && Boolean(fork.value) && view.value === 'thread',
);
const parentFork = computed(() =>
  fork.value?.parentForkId ? (state.value.forks.get(fork.value.parentForkId) ?? null) : null,
);
const lookups = computed(() => explorationIndex(state.value));
const path = computed<MessageHead[]>((previous) =>
  keepSameList(previous, fork.value ? forkPath(fork.value, state.value.messages) : []),
);
const pathIds = computed(() => new Set(path.value.map((message) => message.id)));
const pathIndex = computed(() => new Map(path.value.map((message, index) => [message.id, index])));
// Only the newest messages, and older ones as the reader scrolls up, are on the page.
const {
  messages: shownMessages,
  ready: windowReady,
  hasOlder,
  reveal,
} = useMessageWindow({ state, fork, path, sentinelRef: 'olderSentinel' });
const shownIds = computed(() => shownMessages.value.map((message) => message.id).join());
// Runs of unread updates show as one line until the reader opens them, or a link opens one. Each
// folded update maps to its run's size on its first message and to 0 on the others. A run with an
// update the reader opened stays open while more join it or some of it is read.
const openedUpdateIds = ref(new Set<string>());
watch(
  () => fork.value?.id,
  () => (openedUpdateIds.value = new Set()),
);
const updateGroups = computed(() => collapsedUpdateGroups(path.value));
const foldedUpdates = computed(() => {
  const folded = new Map<string, number>();
  for (const group of updateGroups.value) {
    if (group.some((message) => openedUpdateIds.value.has(message.id))) continue;
    group.forEach((message, index) => folded.set(message.id, index === 0 ? group.length : 0));
  }
  return folded;
});
function openUpdates(messageId: string) {
  const group = updateGroups.value.find((each) => each.some(({ id }) => id === messageId));
  if (!group) return;
  openedUpdateIds.value = new Set([...openedUpdateIds.value, ...group.map(({ id }) => id)]);
}
// What the reader typed in the messages they sent on this path, then in those still queued for
// it; a submit of comments alone has no text.
const sentTexts = computed(() =>
  [
    ...path.value
      .filter((message) => message.role === 'user')
      .map((message) => state.value.bodies.get(message.id) ?? ''),
    ...[...state.value.queuedSubmissions.values()]
      .filter((submission) => submission.forkId === fork.value?.id)
      .sort((first, second) => first.createdAt - second.createdAt)
      .map((submission) => submission.globalMessage),
  ]
    .map((text) => text.trim())
    .filter((text) => text !== ''),
);
const answers = computed(() => path.value.filter((message) => message.role === 'assistant'));
// The agent's answers counted back from the newest, [0], so the user can refer to one as [-2].
const answerIndexes = computed(
  () =>
    new Map(
      answers.value.map((message, index) => [message.id, index - (answers.value.length - 1)]),
    ),
);
const nextAnswerIds = computed(
  () =>
    new Map(
      answers.value
        .slice(0, -1)
        .map((message, index) => [message.id, answers.value[index + 1]!.id]),
    ),
);
const ownStart = computed(() =>
  path.value.findIndex((message) => message.forkId === fork.value?.id),
);
const forkRun = computed(() =>
  fork.value ? (state.value.forkRuns.get(fork.value.id) ?? null) : null,
);
const splitConfirm = computed(() =>
  fork.value ? splitConfirmLabel(fork.value, forkRun.value) : undefined,
);
// The terminal session holds the chat but stopped listening, so queued messages wait for the
// user to wake it there: the app can't.
const terminalPaused = computed(() => {
  const run = forkRun.value;
  return (
    state.value.connected &&
    (!run || run.heldByTerminal) &&
    state.value.sessionStatus === 'paused' &&
    state.value.queuedSubmissions.size > 0 &&
    !waitsForRunner.value
  );
});
const awaitingAnswer = computed(
  () => !!fork.value && awaitsAnswer(fork.value, state.value.messages, forkRun.value ?? undefined),
);
const waitsForRunner = computed(
  () =>
    !!fork.value &&
    waitsForOfflineRunner({
      fork: fork.value,
      run: forkRun.value,
      awaitingAnswer: awaitingAnswer.value,
      runnerOffline: state.value.runnerOffline,
    }),
);
interface AttemptGroup {
  summary: ActivitySummary;
  activities: Activity[];
}
// By the user message a turn answered, each attempt in order, with the steps loaded so far.
const activityGroups = computed<Map<string, AttemptGroup[]>>((previous) => {
  const loaded = new Map<string, Activity[]>();
  for (const activity of (fork.value && lookups.value.activitiesByFork.value.get(fork.value.id)) ??
    []) {
    const key = attemptKey(activity);
    loaded.set(key, [...(loaded.get(key) ?? []), activity]);
  }
  const groups = new Map<string, AttemptGroup[]>();
  const summaries = [...state.value.activitySummaries.values()]
    .filter((summary) => summary.forkId === fork.value?.id)
    .sort((first, second) => first.attempt - second.attempt);
  for (const summary of summaries) {
    const before = previous?.get(summary.afterMessageId);
    const key = attemptKey(summary);
    const kept = before?.find((group) => attemptKey(group.summary) === key);
    const activities = keepSameList(kept?.activities, loaded.get(key) ?? []);
    const group =
      kept && kept.summary === summary && kept.activities === activities
        ? kept
        : { summary, activities };
    groups.set(summary.afterMessageId, [...(groups.get(summary.afterMessageId) ?? []), group]);
  }
  return keepSameMap(
    previous,
    new Map(
      [...groups].map(([messageId, list]) => [
        messageId,
        keepSameList(previous?.get(messageId), list),
      ]),
    ),
  );
});
// A run that posted answers in the middle has a group under each; only the newest is working.
const isWorking = ({ summary }: AttemptGroup) => {
  if (
    forkRun.value?.status !== 'working' ||
    summary.attempt !== forkRun.value.attempt ||
    summary.interrupted
  ) {
    return false;
  }
  for (const groups of activityGroups.value.values()) {
    for (const other of groups) {
      if (
        other.summary.attempt === summary.attempt &&
        !other.summary.interrupted &&
        other.summary.lastAt > summary.lastAt
      ) {
        return false;
      }
    }
  }
  return true;
};
// An answer of the fork's came after the group's newest step, so none of its steps is running. An
// update may come while the turn still works.
const answeredAfter = ({ summary }: AttemptGroup) =>
  [...state.value.messages.values()].some(
    (message) =>
      message.forkId === summary.forkId &&
      message.role === 'assistant' &&
      message.kind !== 'update' &&
      message.createdAt > summary.lastAt,
  );
const newestArrivedAt = ({ summary, activities }: AttemptGroup) => {
  const newest = activities.at(-1);
  return newest?.createdAt === summary.lastAt
    ? state.value.stepsArrivedAt.get(newest.id)
    : undefined;
};
// Claude's request cards, each after the message it asked under and that turn's answers.
const requestsAt = computed(() =>
  requestPlacement(
    [...state.value.requests.values()].filter((request) => request.forkId === fork.value?.id),
    path.value,
  ),
);
const waitingHere = computed(() =>
  fork.value ? waitingRequests(state.value.requests.values(), fork.value.id) : [],
);
// The bar leads to the cards, so it goes while all of them are on screen. Measured against the reply
// box, not the dock, since the bar itself is in the dock.
const waitingCardsInView = useAllInView(
  computed(() => waitingHere.value.map((request) => `r-${request.id}`)),
  () => document.querySelector<HTMLElement>('[data-dock] .reply-bar'),
);
const credentialNames = ref<string[]>([]);
onMounted(() => {
  api
    .runnerCapabilities()
    .then(({ report }) => {
      credentialNames.value = report?.capabilities.credentials.map((each) => each.name) ?? [];
    })
    .catch(() => {});
});
const onDecided = (request: ActionRequest) =>
  applyEvent(state.value, { type: 'request.updated', request });
// A card the reader saw waiting, or approved and waiting for the turn to end, stays in full once it
// has run, so the result shows, until they come back to the fork. Cards that arrive decided, as
// Autonomous ones do, fold at once.
const seenWaiting = ref(new Set<string>());
const notYetRun = computed(() =>
  [...state.value.requests.values()]
    .filter((request) => request.forkId === fork.value?.id && !isHandled(request))
    .map((request) => request.id),
);
watch(
  [() => fork.value?.id, notYetRun],
  ([forkId, waitingIds], previous) => {
    const seen = forkId === previous?.[0] ? seenWaiting.value : new Set<string>();
    seenWaiting.value = new Set([...seen, ...waitingIds]);
  },
  { immediate: true },
);
const loadSteps = (group: AttemptGroup) => void loadAttemptActivities(state.value, group.summary);
const lastAnswer = computed(() => path.value.findLast((message) => message.role === 'assistant'));
const lastUnread = computed(() => path.value.findLast(isUnread));
const attention = computed(() => lookups.value.attentionByFork.value);
const { newIds, markUnread, markReadUpTo } = useReadTracking({ state, fork, path });

// The new fork opens at once, empty, with the answer as the last message of its history.
function forkAtAnswer(message: Message) {
  const forkId = newId('fork');
  outbox.add({
    type: 'fork.create',
    explorationId: props.explorationId,
    forkId,
    parentForkId: message.forkId,
    baseMessageId: message.id,
  });
  void router.push(`/e/${props.explorationId}/f/${forkId}`);
}

// A message of the user's that follows one of Claude's answers in this fork can take the rest of
// the fork into a new one, while Claude is not working on it.
function splittable(message: Message, index: number) {
  const previous = path.value[index - 1];
  return (
    !offline.value &&
    !archived.value &&
    !awaitingAnswer.value &&
    forkRun.value?.status !== 'working' &&
    message.role === 'user' &&
    message.forkId === fork.value?.id &&
    previous?.role === 'assistant' &&
    previous.forkId === fork.value.id
  );
}

// Counts messages rendered again with new text, which moves the comments in them.
const renderedCount = ref(0);
const splitError = ref<{ messageId: string; text: string } | null>(null);
async function splitAt(message: Message) {
  splitError.value = null;
  try {
    const split = await api.splitFork(message.id, newId('fork'));
    applyEvent(state.value, { type: 'fork.split', ...split });
    void router.push(`/e/${props.explorationId}/f/${split.fork.id}#m-${message.id}`);
  } catch (error) {
    splitError.value = {
      messageId: message.id,
      text: error instanceof Error ? error.message : String(error),
    };
  }
}
const answeredPart = computed(() => answeredPartLookup(state.value));
const viewComments = computed<Comment[]>((previous) => {
  const forkComments =
    (fork.value && lookups.value.commentsByViewFork.value.get(fork.value.id)) ?? [];
  const forkId = fork.value?.id;
  const sentMessages = forkId
    ? shownMessages.value.flatMap((message) => sentMessageComment(message, forkId) ?? [])
    : [];
  return keepSameList(previous, [
    ...forkComments.filter((comment) => pathIds.value.has(comment.messageId)),
    ...sentMessages,
  ]);
});
const viewBookmarks = computed<Bookmark[]>((previous) => {
  const order = new Map(path.value.map((message, index) => [message.id, index]));
  const bookmarks = [...state.value.bookmarks.values()]
    .filter((bookmark) => bookmark.forkId === fork.value?.id && order.has(bookmark.messageId))
    .sort(
      (first, second) =>
        order.get(first.messageId)! - order.get(second.messageId)! ||
        first.startOffset - second.startOffset,
    );
  return keepSameList(previous, bookmarks);
});
const bookmarksOpen = ref(false);
const draftsOnly = ref(false);
// Submit with drafts shows them for review in place of the conversation.
const reviewing = ref(false);
const replyBar = ref<InstanceType<typeof ReplyBar> | null>(null);
let scrollBeforeReview = 0;
function startReview() {
  scrollBeforeReview = pageScrollTop();
  reviewing.value = true;
  scrollPageTo({ top: 0 });
}
async function endReview(restoreScroll: boolean) {
  reviewing.value = false;
  if (!restoreScroll) return;
  await nextTick();
  scrollPageTo({ top: scrollBeforeReview });
}
function jumpFromReview(comment: Comment) {
  void endReview(false);
  void router.push({ hash: `#c-${comment.id}` });
}
watch(
  () => fork.value?.id,
  () => {
    draftsOnly.value = false;
    reviewing.value = false;
  },
);
// Every draft shows in drafts-only view, so the messages they are on come first.
watch(draftsOnly, (only) => {
  if (!only) return;
  const first = drafts.value
    .map((draft) => draft.messageId)
    .sort((left, right) => (pathIndex.value.get(left) ?? 0) - (pathIndex.value.get(right) ?? 0))[0];
  if (first) void reveal(first);
});
// Two sources, compared one by one: a getter returning a new array would close the list on every
// update to the fork.
watch(
  [() => fork.value?.id, () => viewBookmarks.value.length === 0],
  () => (bookmarksOpen.value = false),
);
const drafts = computed<Comment[]>((previous) =>
  keepSameList(
    previous,
    viewComments.value.filter((comment) => comment.status === 'draft'),
  ),
);
const reviewDrafts = computed(() =>
  [...drafts.value].sort(
    (left, right) =>
      (pathIndex.value.get(left.messageId) ?? 0) - (pathIndex.value.get(right.messageId) ?? 0) ||
      left.startOffset - right.startOffset ||
      left.createdAt - right.createdAt,
  ),
);
watch(
  () => reviewDrafts.value.length,
  (count) => {
    if (count === 0 && reviewing.value) void endReview(true);
  },
);
// The layer places only the comments on messages the page shows: a card listed under a message
// needs that message on the page when the card is made.
const shownComments = computed<Comment[]>((previous) => {
  const shown = new Set(shownMessages.value.map((message) => message.id));
  return keepSameList(
    previous,
    viewComments.value.filter((comment) => shown.has(comment.messageId)),
  );
});
const queuedSubmissions = computed(() =>
  [...state.value.queuedSubmissions.values()].filter(
    (submission) => submission.forkId === fork.value?.id,
  ),
);
const forksAt = (messageId: string) =>
  lookups.value.childForksByBaseMessage.value.get(messageId) ?? [];
// A message of the user's that waits for the terminal session which has stopped listening: the
// oldest of those the fork hasn't had answered, and of those still queued for it. The clock only
// moves the line on, so a coarse one is enough.
const clock = ref(Date.now());
const clockTimer = setInterval(() => (clock.value = Date.now()), 10_000);
onBeforeUnmount(() => clearInterval(clockTimer));
const oldestWaitingAt = computed(() => {
  const unanswered: number[] = [];
  if (awaitingAnswer.value) {
    for (const message of path.value.toReversed()) {
      if (message.kind === 'update') continue;
      if (message.role !== 'user' || message.forkId !== fork.value?.id) break;
      unanswered.push(message.createdAt);
    }
  }
  const times = [...unanswered, ...queuedSubmissions.value.map(({ createdAt }) => createdAt)];
  return times.length > 0 ? Math.min(...times) : null;
});
const notListeningLine = computed(() => {
  const run = forkRun.value;
  return terminalNotListening({
    answeredByTerminal: (!run || run.heldByTerminal) && !waitsForRunner.value,
    sessionStatus: state.value.connected ? state.value.sessionStatus : 'detached',
    notListeningSince: state.value.notListeningSince ?? null,
    waitingSince: oldestWaitingAt.value,
    now: clock.value,
  });
});
const filesOfSubmission = (submissionId: string) =>
  lookups.value.filesBySubmission.value.get(submissionId) ?? noItems;
const commentCountOf = (submissionId: string) =>
  lookups.value.commentsBySubmission.value.get(submissionId)?.length ?? 0;

let nearBottom = true;
let atEnd = false;
const trackScroll = () => {
  const scroller = pageScroller();
  const distanceFromEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  nearBottom = distanceFromEnd <= nearBottomPx;
  atEnd = distanceFromEnd <= 2;
};
let stopTrackingScroll = () => {};
onMounted(() => (stopTrackingScroll = onPageScroll(trackScroll)));
onBeforeUnmount(() => stopTrackingScroll());

// The reply box growing, as the text wraps onto more lines, takes its height from the scroll
// area: a reader at the end of the fork stays there, rather than losing its last lines under it.
const dock = useTemplateRef<HTMLElement>('dock');
let dockHeight = 0;
const dockResize = new ResizeObserver(() => {
  const height = dock.value?.offsetHeight ?? 0;
  if (dockHeight > 0 && height !== dockHeight && atEnd) scrollPageTo({ top: pageScrollHeight() });
  dockHeight = height;
});
watch(dock, (element, previous) => {
  if (previous) dockResize.unobserve(previous);
  dockHeight = 0;
  if (element) dockResize.observe(element);
});
onBeforeUnmount(() => dockResize.disconnect());
onBeforeUnmount(stopSpeech);

const scrollToBottom = () => scrollPageTo({ top: pageScrollHeight(), behavior: 'smooth' });

async function onSubmitted() {
  const fromReview = reviewing.value;
  reviewing.value = false;
  await nextTick();
  if (!fromReview) return scrollToBottom();
  // The conversation comes back where the review was scrolled, near its top: a smooth scroll from
  // there would ride through the whole fork, and fall short as the new message and cards render.
  scrollPageTo({ top: pageScrollHeight() });
  holdScroll(pageScrollHeight);
}

// Follow new messages only when the reader is already at the end of the fork.
watch(
  () => [fork.value?.id, path.value.at(-1)] as const,
  ([forkId, last], [previousForkId, previousLast]) => {
    if (!last || !previousLast || forkId !== previousForkId || last.id === previousLast.id) return;
    if (!nearBottom) return;
    if (last.role === 'assistant') {
      document
        .getElementById(`m-${last.id}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      scrollToBottom();
    }
  },
  { flush: 'post' },
);

// A link to a message, a comment or a bookmark further up shows everything down from it first.
function linkedMessageId(hash: string) {
  const id = hash.slice(3);
  if (hash.startsWith('#m-')) return id;
  if (hash.startsWith('#b-')) return state.value.bookmarks.get(id)?.messageId ?? null;
  if (!hash.startsWith('#c-')) return null;
  // A message's reply-box text shows as a sent comment under the message it replied to.
  return state.value.comments.get(id)?.messageId ?? state.value.messages.get(id)?.parentId ?? null;
}
watch(
  () => [route.hash, windowReady.value] as const,
  ([hash, ready]) => {
    const messageId = ready ? linkedMessageId(hash) : null;
    if (!messageId) return;
    openUpdates(messageId);
    void reveal(messageId);
  },
  { immediate: true },
);

let handledHash = '';
watch(
  () => [route.hash, shownMessages.value.length, foldedUpdates.value.size] as const,
  ([hash]) => {
    if (!hash.startsWith('#m-') || hash === handledHash) return;
    const target = document.getElementById(hash.slice(1));
    if (!target) return;
    handledHash = hash;
    scrollToAndFlash(target, 'below-header');
  },
  { flush: 'post', immediate: true },
);
</script>

<template>
  <div class="page fork-view fixed-frame">
    <ExplorationHeader
      :state="state"
      page="fork"
      :fork="fork ?? undefined"
      :view="view"
      class="top"
      data-sticky-header
    >
      <template v-if="fork" #title-badge>
        <ForkTitleIcons
          :fork="fork"
          :bookmark-count="viewBookmarks.length"
          :unread="Boolean(lastUnread)"
          :bookmarks-open="bookmarksOpen"
          @toggle-bookmarks="bookmarksOpen = !bookmarksOpen"
        />
      </template>
      <template v-if="fork && path.length > 0" #pinned-actions>
        <button
          type="button"
          class="icon-button"
          title="Scroll to the bottom of the fork"
          @click="scrollToBottom"
        >
          <MediaIcon name="to-end" /><span class="visually-hidden">Scroll to the bottom</span>
        </button>
      </template>
      <template v-if="fork" #actions="{ close, inMenu }">
        <!-- Only a coding fork can start a factory run, so only one may have runs to show. -->
        <button
          v-if="fork.coding && view !== 'factory'"
          type="button"
          :role="inMenu ? 'menuitem' : undefined"
          :class="{ 'icon-button': !inMenu }"
          title="Show the factory runs"
          @click="(close(), openFactory())"
        >
          <MediaIcon name="factory" /><span :class="{ 'visually-hidden': !inMenu }"
            >Factory runs</span
          >
        </button>
        <ConfirmButton
          v-if="lastUnread"
          label="Mark read"
          :role="inMenu ? 'menuitem' : undefined"
          :class="{ 'icon-button': !inMenu }"
          title="Mark every answer in this fork read"
          @confirm="(close(), markReadUpTo(lastUnread.id))"
        >
          <MediaIcon name="read" /><span :class="{ 'visually-hidden': !inMenu }">Mark read</span>
        </ConfirmButton>
        <button
          v-else-if="lastAnswer"
          type="button"
          :role="inMenu ? 'menuitem' : undefined"
          :class="{ 'icon-button': !inMenu }"
          title="Mark this fork unread"
          @click="(close(), markUnread(lastAnswer.id))"
        >
          <MediaIcon name="unread" /><span :class="{ 'visually-hidden': !inMenu }"
            >Mark unread</span
          >
        </button>
        <ForkArchiveControl
          v-if="fork.parentForkId"
          :exploration-id="explorationId"
          :fork="fork"
          :in-menu="inMenu"
          @done="close"
        />
        <button
          v-if="mapColumn"
          type="button"
          :role="inMenu ? 'menuitem' : undefined"
          :class="{ 'icon-button': !inMenu }"
          title="Close this fork, back to the map"
          @click="(close(), router.push(`/e/${explorationId}/map`))"
        >
          <MediaIcon name="close" /><span :class="{ 'visually-hidden': !inMenu }">Close</span>
        </button>
      </template>
      <BookmarkList
        v-if="bookmarksOpen"
        :bookmarks="viewBookmarks"
        @jump="compact && (bookmarksOpen = false)"
      />
      <SpeechPlayer />
    </ExplorationHeader>

    <div class="scroll-area" :[scrollAreaAttribute]="''">
      <p v-if="state.status === 'loading'" class="muted">Loading…</p>
      <p v-else-if="state.status === 'missing'" class="muted">This chat does not exist.</p>
      <p v-else-if="state.status === 'deleted'" class="muted">This chat was deleted.</p>
      <p v-else-if="state.status === 'error'" class="muted">Could not load this chat.</p>
      <p v-else-if="!fork" class="muted">This fork does not exist.</p>

      <FactoryView v-else-if="view === 'factory'" :fork-id="fork.id" :connected="state.connected" />

      <ForkBriefView
        v-else-if="view === 'brief'"
        :fork="fork"
        :brief="state.briefs.get(fork.id) ?? null"
        :path="path"
        :working="forkRun?.status === 'working'"
        :too-long-brief="forkRun?.tooLongBrief ?? null"
      />

      <template v-else>
        <p v-if="path.length === 0" class="muted">
          No messages yet.<template v-if="!archived"> Write the first one below.</template>
        </p>

        <SubmitReview
          v-if="reviewing"
          :fork-id="fork.id"
          :drafts="reviewDrafts"
          :can-confirm="replyBar?.canSubmit ?? false"
          @confirm="replyBar?.send()"
          @cancel="endReview(true)"
          @jump="jumpFromReview"
        />

        <div v-show="!reviewing" class="conversation">
          <div v-if="hasOlder" ref="olderSentinel" class="older" role="status">
            <span class="spinner" aria-hidden="true" />
            Loading earlier messages…
          </div>
          <p v-if="path.length > 0 && !windowReady" class="muted">Loading…</p>
          <template v-for="message in shownMessages" :key="message.id">
            <div v-if="parentFork && pathIndex.get(message.id) === ownStart" class="fork-point">
              Forked from
              <RouterLink
                :to="
                  parentFork.parentForkId
                    ? `/e/${explorationId}/f/${parentFork.id}`
                    : `/e/${explorationId}`
                "
              >
                {{ forkTitle(parentFork) }}
              </RouterLink>
            </div>
            <UpdateGroupLine
              v-if="foldedUpdates.get(message.id)"
              :count="foldedUpdates.get(message.id)!"
              @open="openUpdates(message.id)"
            />
            <ConversationMessage
              v-else-if="!foldedUpdates.has(message.id)"
              :message="message"
              :quoted-comments="lookups.quotedCommentsByMessage.value.get(message.id) ?? noItems"
              :files="lookups.filesByMessage.value.get(message.id) ?? noItems"
              :comment-files="lookups.commentFilesByMessage.value.get(message.id) ?? noItems"
              :shared="ownStart !== -1 && pathIndex.get(message.id)! < ownStart"
              :is-new="newIds.has(message.id)"
              :answered-part="answeredPart"
              :forkable="!archived && forkableFrom(message.id, state)"
              :splittable="splittable(message, pathIndex.get(message.id)!)"
              :split-confirm="splitConfirm"
              :answer-index="answerIndexes.get(message.id) ?? null"
              :next-answer-id="nextAnswerIds.get(message.id) ?? null"
              @mark-unread="markUnread(message.id)"
              @mark-read="markReadUpTo(message.id)"
              @fork="forkAtAnswer(message)"
              @split="splitAt(message)"
              @rendered="renderedCount++"
            />
            <p v-if="splitError?.messageId === message.id" class="split-error" role="alert">
              {{ splitError.text }}
            </p>
            <StepTranscript
              v-for="group in activityGroups.get(message.id) ?? []"
              :key="`${message.id}-${group.summary.attempt}`"
              :summary="group.summary"
              :steps="group.activities"
              :working="isWorking(group)"
              :answered="isWorking(group) && answeredAfter(group)"
              :newest-arrived-at="newestArrivedAt(group)"
              numbered
              @load="loadSteps(group)"
            />
            <RequestList
              :requests="requestsAt.get(message.id) ?? noItems"
              :kept-open="seenWaiting"
              :exploration-id="explorationId"
              :forks="state.forks"
              :note-groups="state.noteGroups"
              :notes="state.notes"
              :messages="state.messages"
              :bodies="state.bodies"
              :credential-names="credentialNames"
              @decided="onDecided"
            />
            <div :id="`comments-${message.id}`" class="message-comments" />
            <template v-for="child in forksAt(message.id)" :key="child.id">
              <RouterLink
                v-if="child.archivedAt === null && child.id !== fork.id"
                :to="`/e/${explorationId}/f/${child.id}`"
                class="reply-fork"
              >
                ↳ Fork: {{ forkTitle(child) }}
                <AttentionDot
                  v-if="attention.get(child.id)"
                  :attention="attention.get(child.id)!"
                />
              </RouterLink>
              <!-- The steps Claude took after the fork was made there. -->
              <StepTranscript
                v-for="group in activityGroups.get(child.id) ?? []"
                :key="`${child.id}-${group.summary.attempt}`"
                :summary="group.summary"
                :steps="group.activities"
                :working="isWorking(group)"
                :answered="isWorking(group) && answeredAfter(group)"
                :newest-arrived-at="newestArrivedAt(group)"
                numbered
                @load="loadSteps(group)"
              />
            </template>
          </template>
          <CommentLayer
            :key="fork.id"
            ref="commentLayer"
            :exploration-id="explorationId"
            :fork-id="fork.id"
            :comments="shownComments"
            :bookmarks="viewBookmarks"
            :layout-key="`${shownIds} ${renderedCount}`"
            :read-only="archived"
            :drafts-only="draftsOnly"
            @show-text="draftsOnly = false"
          />
        </div>

        <template v-if="!reviewing">
          <RequestList
            :requests="requestsAt.get(endOfFork) ?? noItems"
            :kept-open="seenWaiting"
            :exploration-id="explorationId"
            :forks="state.forks"
            :note-groups="state.noteGroups"
            :notes="state.notes"
            :messages="state.messages"
            :bodies="state.bodies"
            :credential-names="credentialNames"
            @decided="onDecided"
          />
          <ForkRunStatus
            :fork-id="fork.id"
            :run="forkRun"
            :awaiting-answer="awaitingAnswer"
            :waits-for-runner="waitsForRunner"
            :coding="fork.coding"
            :terminal-attached="state.terminalAttached"
          />
          <BackgroundTasks
            v-if="forkRun?.backgroundTasks?.length"
            :fork-id="fork.id"
            :tasks="forkRun.backgroundTasks"
          />
          <p v-if="notListeningLine" class="terminal-paused terminal-not-listening" role="status">
            {{ notListeningLine }}
          </p>
          <p v-if="terminalPaused" class="terminal-paused" role="status">
            Messages wait: tell Claude in its terminal to continue.
          </p>
          <CodingRoomHint v-if="!archived" :fork="fork" :run="forkRun" />

          <QueuedSubmissionCard
            v-for="submission in queuedSubmissions"
            :key="submission.id"
            :submission="submission"
            :comment-count="commentCountOf(submission.id)"
            :files="filesOfSubmission(submission.id)"
          />
        </template>
      </template>
    </div>

    <div
      v-if="fork && threadShown"
      v-show="!dockHidden && !reviewing"
      ref="dock"
      class="dock"
      :data-dock="dockHidden || reviewing ? undefined : ''"
    >
      <RequestBar v-if="!draftsOnly && !waitingCardsInView" :requests="waitingHere" />
      <ReplyBar
        v-if="!archived"
        ref="replyBar"
        :exploration-id="explorationId"
        :fork-id="fork.id"
        :drafts="drafts"
        :saved-draft="state.replyDrafts.get(fork.id) ?? null"
        :hint="state.exploration?.title ?? ''"
        :last-message-id="path.at(-1)?.id ?? null"
        :sent-texts="sentTexts"
        @submitted="onSubmitted"
        @review="startReview"
        :drafts-only="draftsOnly"
        @show-drafts="commentLayer?.showDrafts()"
        @hide-drafts="commentLayer?.hideDrafts()"
        @show-only-drafts="draftsOnly = true"
        @show-text="draftsOnly = false"
      />
    </div>
  </div>
</template>

<style scoped>
.split-error {
  color: var(--danger);
}

/* Where older messages come in, shown while there are any: a fast scroll that reaches it sees
   them on their way, and they take its place. */
.older {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 6rem;
  color: var(--text-muted);
  font-size: 0.875rem;
}

.spinner {
  width: 1rem;
  height: 1rem;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.top {
  position: relative;
  /* Above an expanded card or editor (7), so menus that open from the header show over it, and
     above the dock (8), which a short screen can bring up under the header's menus. */
  z-index: 9;
  background: var(--background);
}

.conversation {
  position: relative;
  /* Room under the last line for the buttons on a selection, which stay below it on a phone. */
  padding-bottom: 1.5rem;
  -webkit-tap-highlight-color: transparent;
}

.conversation :deep(.message) {
  scroll-margin-top: 6rem;
}

.fork-point {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 1.5rem 0 0.5rem;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.fork-point::before,
.fork-point::after {
  content: '';
  flex: 1;
  border-top: 1px solid var(--border);
}

.terminal-paused {
  margin: 0.75rem 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--warning);
  border-radius: var(--radius);
  color: var(--warning);
}

.reply-fork {
  display: block;
  margin: 0 0 0.75rem;
  font-size: 0.85rem;
  color: var(--fork);
}

.dock {
  position: relative;
  /* Above an expanded card or editor (7), so its menus show over it. */
  z-index: 8;
  background: var(--background);
  /* Chrome advises against the changing safe-area-inset-bottom here: it stops hiding its bottom bar. The maximum inset keeps the reply box above the gesture bar and never changes. */
  padding-bottom: env(safe-area-max-inset-bottom, 0px);
}
</style>
