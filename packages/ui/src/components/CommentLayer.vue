<script setup lang="ts">
import { actionButtonHeight, actionButtonWidth, touchButtonOffset } from '../lib/action-placement';
import { inTextOrder } from '@shared/fork-groups';
import { insertedAttribute } from '@shared/speech-blocks';
import type { Bookmark, Comment } from '@shared/types';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  anchorOfRange,
  clampToRoot,
  locateAnchor,
  textNodes,
  type TextAnchor,
} from '../lib/anchoring';
import {
  fitToTable,
  insertInTableRow,
  removeMount,
  sitsApartFromText,
  wholeBlockAround,
  tableCellAt,
} from '../lib/comment-placement';
import { lineBoxes, nestingLevels, outlinePath } from '../lib/outlines';
import { useCopied } from '../composables/useCopied';
import { chipAt, chipTarget, clickedWithKeyboard, type ChipTarget } from '../lib/reference-click';
import { blockClipboardText } from '../lib/clipboard';
import { scrollToAndFlash } from '../lib/flash';
import {
  blockIndexAt,
  blockTextRange,
  pickableElementAt,
  speechBlocks,
} from '../lib/speech-blocks';
import { stopJoining } from '../stores/fork-joining';
import { newId, outbox } from '../stores/outbox';
import { playBlock, speech } from '../stores/speech';
import { useMediaQuery } from '../composables/useMediaQuery';
import CommentCard from './CommentCard.vue';
import CommentEditor from './CommentEditor.vue';
import ForkGroupCard from './ForkGroupCard.vue';
import MediaIcon from './MediaIcon.vue';

const props = defineProps<{
  explorationId: string;
  forkId: string;
  comments: Comment[];
  bookmarks: Bookmark[];
  layoutKey: string;
  readOnly: boolean;
  // Only the drafts show, one under another, in place of the conversation.
  draftsOnly: boolean;
}>();
const emit = defineEmits<{ showText: [] }>();

const flashMs = 1_400;
// Each comment around another sits this much further out, up to the room between lines.
const outlineOutset = { base: 1, step: 2, maxLevel: 3 };
const selectionSettleMs = 300;

const route = useRoute();
const coarsePointer = useMediaQuery('(pointer: coarse)');
const router = useRouter();
const layer = ref<HTMLElement | null>(null);
const layerWidth = ref(0);
const anchors = shallowRef(new Map<string, Range>());
const bookmarkRanges = shallowRef(new Map<string, Range>());
// The messages on the page, top to bottom, for putting comments in the order of their text.
const messageOrder = shallowRef<string[]>([]);
const outlines = shallowRef<{ commentId: string; path: string }[]>([]);
// Comments open in the text right after what they quote, with a tap on it or when written, and
// stay open until closed.
interface OpenedPlace {
  key: string;
  messageId: string;
  anchor: TextAnchor;
  ids: Set<string>;
  mount: HTMLElement;
  actionsMount: HTMLElement;
  editorMount: HTMLElement;
  cardsMount: HTMLElement;
  // After a table or code block, away from its text: its cards show their quotes.
  apart: boolean;
}
const openedPlaces = shallowRef<OpenedPlace[]>([]);
// The opened place a picked block's buttons sit in, between its text and the cards.
const actionsPlaceKey = ref<string | null>(null);
interface ActionsPlacement {
  messageId: string;
  anchor: TextAnchor;
  buttonTop: number;
  buttonLeft: number;
}

const selection = ref<ActionsPlacement | null>(null);
// A block picked with a tap: commented on as a whole, or read aloud from.
// A chip clicked in it is armed: the block's buttons then include one that opens what it names.
const picked = ref<
  | (ActionsPlacement & {
      blockIndex: number;
      speakable: boolean;
      chip: (ChipTarget & { element: HTMLAnchorElement }) | null;
    })
  | null
>(null);
let pickedElement: HTMLElement | null = null;
const openChipButton = ref<HTMLButtonElement | null>(null);
const { copied, copy } = useCopied();
const actions = computed(() => picked.value ?? selection.value);
const commentable = computed(() => actions.value !== null && !props.readOnly);
// A selection or block that overlaps a bookmark offers to remove it instead of adding another.
const overlappedBookmark = computed(() => {
  const current = actions.value;
  if (!current) return null;
  const { startOffset, endOffset } = current.anchor;
  return (
    props.bookmarks.find(
      (bookmark) =>
        bookmark.messageId === current.messageId &&
        bookmark.startOffset < endOffset &&
        startOffset < bookmark.endOffset,
    ) ?? null
  );
});
const playable = computed(() => picked.value?.speakable === true);
const actionsPlace = computed(() =>
  picked.value
    ? openedPlaces.value.find((place) => place.key === actionsPlaceKey.value)
    : undefined,
);
const pickedPlaying = computed(
  () =>
    speech.playing &&
    speech.playback?.id === picked.value?.messageId &&
    speech.playback?.index === picked.value?.blockIndex,
);
// Each editor sits in the text after its quote, so several can be open.
interface OpenEditor {
  key: string;
  messageId: string;
  anchor: TextAnchor;
  commentId: string | null;
  placeKey: string;
}
const editors = ref<OpenEditor[]>([]);
const editedIds = computed(
  () => new Set(editors.value.flatMap((editor) => (editor.commentId ? [editor.commentId] : []))),
);
// A comment shows once: in its editor, or in one place. Opening it again elsewhere would show it
// twice once its editor closes into its own place.
const isOpen = (commentId: string) =>
  editedIds.value.has(commentId) || openedPlaces.value.some((place) => place.ids.has(commentId));
const placeOfEditor = (editor: OpenEditor) =>
  openedPlaces.value.find((place) => place.key === editor.placeKey);
// A comment open in an editor shows there, not also as a card. A sent comment that quotes text
// shows in the reply it went with, and its fork as a link under the message, so it needs no card.
// A saved note keeps its card, which is the way to the note, and a sent general comment keeps its
// card under its message, where an answer's card of it leads. Drafts-only view shows only drafts.
const shownComments = computed(() =>
  props.comments.filter(
    (comment) =>
      !editedIds.value.has(comment.id) &&
      (props.draftsOnly
        ? comment.status === 'draft'
        : comment.status !== 'submitted' || comment.type === 'note' || comment.quote === ''),
  ),
);

const container = () => layer.value?.parentElement ?? null;
const anchorRootOf = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
    '[data-anchor-root]',
  ) ?? null;
const insertedAround = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest(`[${insertedAttribute}]`) != null;
const firstLineRect = (range: Range) => range.getClientRects()[0] ?? range.getBoundingClientRect();

const relative = (rect: DOMRect, base = layer.value!.getBoundingClientRect()) => ({
  top: rect.top - base.top,
  left: rect.left - base.left,
  right: rect.right - base.left,
  bottom: rect.bottom - base.top,
});

type AnchoredItem = TextAnchor & { id: string; messageId: string };

// The messages on the page in text order, each reading its text nodes once, when first needed.
function anchorRootsIn(root: HTMLElement) {
  const elements = [...root.querySelectorAll<HTMLElement>('[data-anchor-root]')];
  const nodesByElement = new Map<HTMLElement, Text[]>();
  const nodesOf = (element: HTMLElement) => {
    const nodes = nodesByElement.get(element) ?? textNodes(element);
    nodesByElement.set(element, nodes);
    return nodes;
  };
  return {
    byMessage: new Map(elements.map((element) => [element.dataset.anchorRoot!, element])),
    nodesOf,
  };
}

function locateAll(roots: ReturnType<typeof anchorRootsIn>, items: AnchoredItem[]) {
  const ranges = new Map<string, Range>();
  for (const item of items) {
    const element = roots.byMessage.get(item.messageId);
    const range = element && locateAnchor(element, item, roots.nodesOf(element));
    if (range) ranges.set(item.id, range);
  }
  return ranges;
}

// What decides where comments and bookmarks sit. A change to anything else, such as a comment's
// text or status, leaves them where they are, so the text is not searched and measured again.
const anchorSignature = (items: AnchoredItem[]) =>
  items
    .map(({ id, messageId, startOffset, endOffset, quote }) =>
      [id, messageId, startOffset, endOffset, quote].join(' '),
    )
    .join('\n');
const commentSignature = (comments: Comment[]) =>
  `${anchorSignature(comments)}\n${comments.flatMap((comment) => (comment.editBody === null ? [] : [comment.id])).join()}`;

function reanchor() {
  const root = container();
  if (!root) return;
  restorePlaces(root);
  const roots = anchorRootsIn(root);
  anchors.value = locateAll(roots, props.comments);
  bookmarkRanges.value = locateAll(roots, props.bookmarks);
  dropGoneComments();
  openBeingEdited();
  messageOrder.value = [...roots.byMessage.keys()];
  observeVisibility(roots.byMessage.values());
  paintHighlights();
  measure();
}

// Outlines are drawn only around text near the screen: measuring a quote lays out its message,
// which is costly for a long chat and wasted on text nobody sees.
const visibleMessages = shallowRef(new Set<string>());
const visibilityMargin = '50% 0px';
let visibilityObserver: IntersectionObserver | null = null;
function observeVisibility(elements: Iterable<HTMLElement>) {
  visibilityObserver?.disconnect();
  visibilityObserver = new IntersectionObserver(
    (entries) => {
      const visible = new Set(visibleMessages.value);
      for (const entry of entries) {
        const messageId = (entry.target as HTMLElement).dataset.anchorRoot!;
        if (entry.isIntersecting) visible.add(messageId);
        else visible.delete(messageId);
      }
      visibleMessages.value = visible;
      scheduleMeasure();
    },
    { rootMargin: visibilityMargin },
  );
  for (const element of elements) visibilityObserver.observe(element);
}

let measureFrame = 0;
function scheduleMeasure() {
  if (measureFrame) return;
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0;
    measure();
  });
}

function measure() {
  if (!layer.value) return;
  layerWidth.value = layer.value.clientWidth;
  for (const place of openedPlaces.value) fitToMessageWidth(place.mount);
  if (props.draftsOnly) markDraftPaths();
  measureOutlines();
}

function measureOutlines() {
  const quoted = props.comments.filter((comment) => {
    const range = anchors.value.get(comment.id);
    return range && !range.collapsed && visibleMessages.value.has(comment.messageId);
  });
  const levels = nestingLevels(quoted);
  const openedBoxes = openedPlaces.value.map((place) => place.mount.getBoundingClientRect());
  const insideOpened = (rect: DOMRect) =>
    openedBoxes.some((box) => rect.top >= box.top && rect.bottom <= box.bottom);
  const base = layer.value!.getBoundingClientRect();
  outlines.value = quoted.map((comment) => {
    const rects = [...anchors.value.get(comment.id)!.getClientRects()];
    const level = Math.min(levels.get(comment.id)!, outlineOutset.maxLevel);
    return {
      commentId: comment.id,
      path: outlinePath(
        lineBoxes(rects.filter((rect) => !insideOpened(rect)).map((rect) => relative(rect, base))),
        outlineOutset.base + outlineOutset.step * level,
      ),
    };
  });
}

// Outlines keep their place until the anchors move, while the comments' kind and status show
// as they are now.
const shownOutlines = computed(() => {
  const byId = new Map(props.comments.map((comment) => [comment.id, comment]));
  return outlines.value.flatMap(({ commentId, path }) => {
    const comment = byId.get(commentId);
    return comment ? [{ comment, path }] : [];
  });
});

const outlineKind = (comment: Comment) => (comment.forkGroupId ? 'fork' : comment.type);
function paintHighlights() {
  if (!('highlights' in CSS)) return;
  CSS.highlights.set('bookmark', new Highlight(...bookmarkRanges.value.values()));
}

function flash(range: Range) {
  if (!('highlights' in CSS)) return;
  CSS.highlights.set('comment-flash', new Highlight(range));
  setTimeout(() => CSS.highlights.delete('comment-flash'), flashMs);
}

function scrollToComment(commentId: string) {
  const range = anchors.value.get(commentId);
  return range ? scrollToRange(range) : false;
}

function scrollToRange(range: Range) {
  const header = document.querySelector('[data-sticky-header]');
  const headerHeight = header ? header.getBoundingClientRect().height : 0;
  const top = firstLineRect(range).top + window.scrollY - headerHeight - 140;
  window.scrollTo({ top, behavior: 'smooth' });
  if (!range.collapsed) flash(range);
  return true;
}

// A comment on its own, or the comments of a fork group in text order. A group shows as one card
// at the place of its first comment.
function cardEntriesOf(comments: Comment[]) {
  const entries = new Map<string, Comment[]>();
  for (const comment of inTextOrder(comments, messageOrder.value)) {
    const key = comment.forkGroupId ?? comment.id;
    entries.set(key, [...(entries.get(key) ?? []), comment]);
  }
  return [...entries.values()].map((group) => ({ first: group[0]!, comments: group }));
}

const cardEntries = computed(() => cardEntriesOf(shownComments.value));

// Sent comments open too, as the way from the text to what was asked. A fork group opens whole,
// once, in the first open place that holds one of its comments.
const groupPlaces = computed(() => {
  const places = new Map<string, string>();
  for (const place of openedPlaces.value) {
    for (const comment of props.comments) {
      if (place.ids.has(comment.id) && comment.forkGroupId && !places.has(comment.forkGroupId)) {
        places.set(comment.forkGroupId, place.key);
      }
    }
  }
  return places;
});

function placeEntries(place: OpenedPlace) {
  return cardEntriesOf(
    props.comments.filter((comment) => {
      if (editedIds.value.has(comment.id)) return false;
      if (props.draftsOnly && comment.status !== 'draft') return false;
      if (comment.forkGroupId) return groupPlaces.value.get(comment.forkGroupId) === place.key;
      return place.ids.has(comment.id);
    }),
  );
}

// Only general comments are listed under their message; the others open with a tap on the text
// they quote.
const listedComments = computed(() => {
  const byMessage = new Map<string, (typeof cardEntries.value)[number][]>();
  for (const entry of cardEntries.value.filter(({ first }) => !first.quote)) {
    const { messageId } = entry.first;
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), entry]);
  }
  return [...byMessage].map(([messageId, entries]) => ({ messageId, entries }));
});

let mouseButtonDown = false;
let selectionAtPointerDown = false;
let selectionTimer: ReturnType<typeof setTimeout> | undefined;

function onPointerDown(event: PointerEvent) {
  if (event.pointerType === 'mouse') mouseButtonDown = true;
  selectionAtPointerDown = window.getSelection()?.isCollapsed === false;
  if (event.target instanceof Node && !container()?.contains(event.target)) unpick();
}

function onMouseUp() {
  mouseButtonDown = false;
  setTimeout(showCommentButton);
}

function placeActions(
  root: HTMLElement,
  range: Range,
  width: number,
  clearHandles: boolean,
): ActionsPlacement | null {
  const anchor = anchorOfRange(root, range);
  if (!anchor) return null;
  const rects = range.getClientRects();
  const lastLine = relative(rects[rects.length - 1] ?? range.getBoundingClientRect());
  const firstLine = relative(firstLineRect(range));
  const height = coarsePointer.value ? actionButtonHeight.touch : actionButtonHeight.mouse;
  const below = lastLine.bottom + 4 + (clearHandles && coarsePointer.value ? touchButtonOffset : 0);
  // The reply box covers what is below it. With a mouse the buttons then go above the text. On a
  // touch screen the system's own menu is above it, so they stay below and the page scrolls up.
  const dockTop = document.querySelector('[data-dock]')?.getBoundingClientRect().top ?? Infinity;
  const layerTop = layer.value!.getBoundingClientRect().top;
  const coveredBy = layerTop + below + height + 8 - dockTop;
  if (coveredBy > 0 && coarsePointer.value) window.scrollBy({ top: coveredBy, behavior: 'smooth' });
  return {
    messageId: root.dataset.anchorRoot!,
    anchor,
    buttonTop: coveredBy > 0 && !coarsePointer.value ? firstLine.top - 4 - height : below,
    buttonLeft: Math.max(0, Math.min(lastLine.right + 6, layerWidth.value - width)),
  };
}

function showCommentButton() {
  const current = window.getSelection();
  if (!current || current.isCollapsed || current.rangeCount === 0) {
    selection.value = null;
    return;
  }
  const selected = current.getRangeAt(0);
  // Text selected inside a card is the user's to copy, not a new comment's quote.
  if (insertedAround(selected.commonAncestorContainer)) {
    selection.value = null;
    return;
  }
  const root = anchorRootOf(selected.startContainer) ?? anchorRootOf(selected.endContainer);
  if (!root || !container()?.contains(root)) {
    selection.value = null;
    return;
  }
  const buttonCount = props.readOnly ? 1 : 2;
  const width =
    buttonCount * (coarsePointer.value ? actionButtonWidth.touch : actionButtonWidth.mouse);
  selection.value = placeActions(root, clampToRoot(root, selected), width, true);
  if (selection.value) unpick();
}

function highlightPicked(element: HTMLElement | null) {
  pickedElement?.classList.remove('picked');
  pickedElement = element;
  element?.classList.add('picked');
}

function unpick() {
  picked.value?.chip?.element.classList.remove('ref-armed');
  picked.value = null;
  highlightPicked(null);
}

function pick(
  root: HTMLElement,
  element: HTMLElement,
  blockIndex: number,
  chip: HTMLAnchorElement | null,
) {
  const speakable = root.dataset.speakable !== undefined;
  const buttonCount = 1 + (props.readOnly ? 0 : 2) + (speakable ? 1 : 0) + (chip ? 1 : 0);
  const width =
    buttonCount * (coarsePointer.value ? actionButtonWidth.touch : actionButtonWidth.mouse);
  const placement = placeActions(root, blockTextRange(element), width, false);
  if (!placement) return;
  picked.value = {
    ...placement,
    blockIndex,
    speakable,
    chip: chip ? { ...chipTarget(chip), element: chip } : null,
  };
  chip?.classList.add('ref-armed');
  copied.value = false;
  highlightPicked(element);
}

// A tap on a block picks it; a tap on the picked block or anywhere else lets it go. A tap that
// only clears a text selection picks nothing.
// The same tap also opens the comments on the tapped text.
async function onClick(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  // A chip in the text is a click on its section too; it only adds a button to the section's.
  const found = chipAt(event);
  const chip =
    found && !found.closest('.answer-tags') && found.closest('[data-anchor-root]') ? found : null;
  const ignored = `[${insertedAttribute}], .answer-tags, button, a, input, textarea, select, label`;
  if (!chip && target.closest(ignored)) return;
  if (selectionAtPointerDown || !window.getSelection()?.isCollapsed) {
    unpick();
    return;
  }
  const root = (chip ?? target).closest<HTMLElement>('[data-anchor-root]');
  const blocks = root && container()?.contains(root) ? speechBlocks(root) : [];
  const block = blocks[blockIndexAt(blocks, chip ?? target)];
  const element = block && pickableElementAt(block.element, chip ?? target);
  const armedBefore = picked.value?.chip?.element ?? null;
  // The block is let go by a tap on it again, or on its armed chip again; another chip in it
  // only moves the arming.
  const letGo = element === pickedElement && (chip === null || chip === armedBefore);
  unpick();
  if (!root || !block || !element || letGo) return;
  actionsPlaceKey.value = openCommentsAt(event.clientX, event.clientY, chip)?.key ?? null;
  await nextTick();
  pick(root, element, blocks.indexOf(block), chip);
  if (chip && clickedWithKeyboard(event)) {
    await nextTick();
    openChipButton.value?.focus();
  }
}

async function openChip() {
  const chip = picked.value?.chip;
  if (!chip) return;
  unpick();
  await router.push(chip.href);
}

// Escape lets go of an armed chip, and hands the keyboard back to the chip.
function onEscape(event: KeyboardEvent) {
  const chip = picked.value?.chip;
  if (event.key !== 'Escape' || !chip) return;
  unpick();
  chip.element.focus();
}

// A chip's label is an inserted element, outside every comment's quote, so a click on a chip counts
// as a click on the text the chip is made of.
function caretInChip(chip: HTMLAnchorElement) {
  const node = textNodes(chip)[0];
  return node ? { node, offset: Math.floor(node.length / 2) } : null;
}

function caretAt(x: number, y: number) {
  const position = document.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

// Every comment covering the tapped spot opens after its own quote. Comments whose quotes end at
// the same point share one place. The block's buttons go to the place of the smallest quote.
function openCommentsAt(x: number, y: number, chip: HTMLAnchorElement | null) {
  const caret = chip ? caretInChip(chip) : caretAt(x, y);
  if (!caret) return null;
  const hits = props.comments.flatMap((comment) => {
    const range = anchors.value.get(comment.id);
    return range && !range.collapsed && range.isPointInRange(caret.node, caret.offset)
      ? [{ comment, range }]
      : [];
  });
  const smallest = hits.sort(
    (first, second) => first.range.toString().length - second.range.toString().length,
  )[0];
  if (!smallest) return null;
  const placeHolding = (id: string) => openedPlaces.value.find((place) => place.ids.has(id));
  const closedByEnd: { range: Range; comments: Comment[] }[] = [];
  for (const { comment, range } of hits) {
    if (isOpen(comment.id)) continue;
    const sameEnd = closedByEnd.find(
      (group) => group.range.compareBoundaryPoints(Range.END_TO_END, range) === 0,
    );
    if (sameEnd) sameEnd.comments.push(comment);
    else closedByEnd.push({ range, comments: [comment] });
  }
  for (const { range, comments } of closedByEnd) {
    const ids = comments.map((comment) => comment.id);
    openPlace(comments[0]!.messageId, comments[0]!, range, ids);
  }
  return placeHolding(smallest.comment.id) ?? null;
}

function openPlace(messageId: string, anchor: TextAnchor, range: Range, ids: string[]) {
  const mount = document.createElement('span');
  mount.setAttribute(insertedAttribute, '');
  mount.className = 'opened-comments';
  const [actionsMount, editorMount, cardsMount] = [0, 1, 2].map(() =>
    document.createElement('span'),
  ) as [HTMLElement, HTMLElement, HTMLElement];
  mount.append(actionsMount, editorMount, cardsMount);
  insertAfterRange(range, mount, anchor.endOffset);
  fitToMessageWidth(mount);
  const { quote, startOffset, endOffset } = anchor;
  const place: OpenedPlace = {
    key: newId(),
    messageId,
    anchor: { quote, startOffset, endOffset },
    ids: new Set(ids),
    mount,
    actionsMount,
    editorMount,
    cardsMount,
    apart: sitsApartFromText(range),
  };
  openedPlaces.value = [...openedPlaces.value, place];
  return place;
}

// A message that renders again drops what was inserted into it, so open places go back in.
function restorePlaces(root: HTMLElement) {
  const lost = openedPlaces.value.filter((place) => {
    if (place.mount.isConnected) return false;
    const anchorRoot = root.querySelector<HTMLElement>(`[data-anchor-root="${place.messageId}"]`);
    const range = anchorRoot && locateAnchor(anchorRoot, place.anchor);
    if (!range) return true;
    insertAfterRange(range, place.mount, place.anchor.endOffset);
    return false;
  });
  for (const place of lost) closePlace(place);
}

// A deleted comment leaves its place, and a place left empty closes.
function dropGoneComments() {
  const existing = new Set(props.comments.map((comment) => comment.id));
  for (const place of openedPlaces.value) {
    if ([...place.ids].some((id) => !existing.has(id))) {
      setPlaceIds(place, new Set([...place.ids].filter((id) => existing.has(id))));
    }
  }
}

// A card left in its editor, on this device or another, opens again so the text isn't lost from
// sight.
function openBeingEdited() {
  for (const comment of props.comments) {
    const range = anchors.value.get(comment.id);
    if (comment.editBody === null || isOpen(comment.id)) continue;
    if (range && !range.collapsed) openPlace(comment.messageId, comment, range, [comment.id]);
  }
}

// Cards inside a list item or a quote span the whole message, not only the indented text.
function fitToMessageWidth(mount: HTMLElement) {
  const root = mount.closest<HTMLElement>('[data-anchor-root]');
  if (!root || fitToTable(mount)) return;
  mount.style.marginLeft = '';
  mount.style.width = '';
  const indent = mount.getBoundingClientRect().left - root.getBoundingClientRect().left;
  mount.style.marginLeft = `${-indent}px`;
  mount.style.width = `${root.clientWidth}px`;
}

// After the quote, outside any link or bold text around its end; after a code block or table
// as a whole, since a card cannot sit inside them.
function insertAfterRange(range: Range, mount: HTMLElement, endOffset: number) {
  const cell = tableCellAt(range);
  if (cell) return insertInTableRow(cell, mount, endOffset);
  const end = range.endContainer;
  const element = end instanceof Element ? end : end.parentElement!;
  const whole = wholeBlockAround(range);
  if (whole) return whole.after(mount);
  const root = element.closest('[data-anchor-root]')!;
  const block =
    element.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, th, td') ?? root;
  let outermostInline: Element | null = null;
  for (
    let inline: Element | null = element;
    inline && inline !== block;
    inline = inline.parentElement
  ) {
    outermostInline = inline;
  }
  if (outermostInline) return outermostInline.after(mount);
  const point = document.createRange();
  point.setStart(end, range.endOffset);
  point.insertNode(mount);
}

function closePlace(place: OpenedPlace) {
  if (actionsPlaceKey.value === place.key) {
    unpick();
    actionsPlaceKey.value = null;
  }
  editors.value = editors.value.filter((editor) => editor.placeKey !== place.key);
  openedPlaces.value = openedPlaces.value.filter((opened) => opened !== place);
  removeMount(place.mount);
}

function closeAllPlaces() {
  for (const place of openedPlaces.value) closePlace(place);
}

function setPlaceIds(place: OpenedPlace, ids: Set<string>) {
  if (ids.size === 0 && !editors.value.some((editor) => editor.placeKey === place.key)) {
    closePlace(place);
    return;
  }
  openedPlaces.value = openedPlaces.value.map((opened) =>
    opened === place ? { ...place, ids } : opened,
  );
}

// A link to a comment opens it in the text, even when sent.
function reveal(commentId: string, range: Range) {
  const comment = props.comments.find(({ id }) => id === commentId);
  if (!comment || range.collapsed) return;
  if (isOpen(commentId)) return;
  openPlace(comment.messageId, comment, range, [commentId]);
}

function closeCards(place: OpenedPlace, comments: Comment[]) {
  const closed = new Set(comments.map((comment) => comment.id));
  setPlaceIds(place, new Set([...place.ids].filter((id) => !closed.has(id))));
  measure();
}

function playPicked() {
  if (!picked.value) return;
  const { messageId, blockIndex } = picked.value;
  const root = container()?.querySelector<HTMLElement>(`[data-anchor-root="${messageId}"]`);
  if (!root) return;
  playBlock(
    { messageId },
    speechBlocks(root).map(({ block }) => block),
    blockIndex,
  );
  unpick();
}

const copyPicked = () => pickedElement && copy(blockClipboardText(pickedElement));

// Touch and keyboard selections have no mouseup, so the button follows a selection that settled.
function onSelectionChange() {
  if (window.getSelection()?.isCollapsed) selection.value = null;
  if (mouseButtonDown) return;
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(showCommentButton, selectionSettleMs);
}

// The editor opens in the text after the quote, where the saved comment then shows.
function openEditor() {
  if (!actions.value) return;
  const { messageId, anchor } = actions.value;
  const anchorRoot = container()?.querySelector<HTMLElement>(`[data-anchor-root="${messageId}"]`);
  const range = anchorRoot && locateAnchor(anchorRoot, anchor);
  if (!range) return;
  const place = openPlace(messageId, anchor, range, []);
  editors.value.push({ key: newId(), messageId, anchor, commentId: null, placeKey: place.key });
  selection.value = null;
  unpick();
}

function toggleBookmark() {
  const current = actions.value;
  if (!current) return;
  const bookmark = overlappedBookmark.value;
  if (bookmark) {
    outbox.add({
      type: 'bookmark.delete',
      explorationId: props.explorationId,
      bookmarkId: bookmark.id,
    });
  } else {
    outbox.add({
      type: 'bookmark.create',
      explorationId: props.explorationId,
      bookmark: {
        id: newId(),
        forkId: props.forkId,
        messageId: current.messageId,
        ...current.anchor,
      },
    });
  }
  selection.value = null;
  unpick();
  window.getSelection()?.removeAllRanges();
}

function closeEditor(editor: OpenEditor, savedCommentId: string | null) {
  const place = placeOfEditor(editor);
  editors.value = editors.value.filter(({ key }) => key !== editor.key);
  window.getSelection()?.removeAllRanges();
  if (!place) return;
  setPlaceIds(place, new Set([...place.ids, ...(savedCommentId ? [savedCommentId] : [])]));
}

function openSubmitted(comment: Comment) {
  if (comment.createdForkId) {
    void router.push(`/e/${props.explorationId}/f/${comment.createdForkId}`);
  } else if (comment.createdNoteId) {
    void router.push(`/e/${props.explorationId}/notes#n-${comment.createdNoteId}`);
  } else if (comment.replyMessageId) {
    void router.push({ hash: `#m-${comment.replyMessageId}` });
  }
}

// Opens every draft that quotes text, each after its quote.
function showDrafts() {
  for (const comment of props.comments) {
    const range = anchors.value.get(comment.id);
    if (comment.status !== 'draft' || isOpen(comment.id)) continue;
    if (range && !range.collapsed) openPlace(comment.messageId, comment, range, [comment.id]);
  }
  measure();
}

// Closes the drafts left open, keeping editors and other comments where they are.
function hideDrafts() {
  const drafts = new Set(
    props.comments.flatMap((comment) => (comment.status === 'draft' ? [comment.id] : [])),
  );
  for (const place of openedPlaces.value) {
    setPlaceIds(place, new Set([...place.ids].filter((id) => !drafts.has(id))));
  }
  measure();
}

defineExpose({ showDrafts, hideDrafts });

const draftsOnlyClass = 'drafts-only';
const keptAttribute = 'data-drafts-kept';
const pathAttribute = 'data-drafts-path';

function clearDraftPaths(root: HTMLElement) {
  for (const element of root.querySelectorAll(`[${keptAttribute}], [${pathAttribute}]`)) {
    element.removeAttribute(keptAttribute);
    element.removeAttribute(pathAttribute);
  }
}

// What stays in drafts-only view: the open draft cards and editors, the general drafts under their messages, and
// the layer itself. Their ancestors are marked so they stay too, but with no size of their own.
function markDraftPaths() {
  const root = container();
  if (!root || !layer.value) return;
  clearDraftPaths(root);
  const listedDrafts = listedComments.value.filter(({ entries }) =>
    entries.some(({ comments }) => comments.some((comment) => comment.status === 'draft')),
  );
  const kept = [
    layer.value,
    ...openedPlaces.value
      .filter(
        (place) =>
          placeEntries(place).length > 0 ||
          editors.value.some((editor) => editor.placeKey === place.key),
      )
      .map((place) => place.mount),
    ...listedDrafts.flatMap(
      ({ messageId }) => root.querySelector<HTMLElement>(`#comments-${messageId}`) ?? [],
    ),
  ];
  for (const element of kept) {
    element.setAttribute(keptAttribute, '');
    for (let parent = element.parentElement; parent && parent !== root;) {
      parent.setAttribute(pathAttribute, '');
      parent = parent.parentElement;
    }
  }
}

const stickyHeaderBottom = () =>
  document.querySelector('[data-sticky-header]')?.getBoundingClientRect().bottom ?? 0;

// The first card at or below the header, to keep where it is on screen when the text comes back.
function cardOnScreen(root: HTMLElement) {
  const headerBottom = stickyHeaderBottom();
  const cards = root.querySelectorAll<HTMLElement>(`[${keptAttribute}]:not(.comment-layer)`);
  return [...cards].find((card) => card.getBoundingClientRect().bottom > headerBottom) ?? null;
}

let jumpAfterShowingText: string | null = null;

// From a card's quote in drafts-only view, the text comes back first, then the quote shows.
function jumpToText(commentId: string) {
  if (!props.draftsOnly) return scrollToComment(commentId);
  jumpAfterShowingText = commentId;
  emit('showText');
}

async function showOnlyDrafts(root: HTMLElement) {
  showDrafts();
  root.classList.add(draftsOnlyClass);
  markDraftPaths();
  await nextTick();
  markDraftPaths();
  window.scrollTo({ top: 0 });
  measure();
}

async function showText(root: HTMLElement) {
  const card = cardOnScreen(root);
  const cardTop = card?.getBoundingClientRect().top ?? 0;
  root.classList.remove(draftsOnlyClass);
  clearDraftPaths(root);
  measure();
  const jumpTo = jumpAfterShowingText;
  jumpAfterShowingText = null;
  if (jumpTo) {
    await nextTick();
    scrollToComment(jumpTo);
  } else if (card?.isConnected) {
    window.scrollBy({ top: card.getBoundingClientRect().top - cardTop });
  }
}

watch(
  () => props.draftsOnly,
  (draftsOnly) => {
    const root = container();
    if (!root) return;
    if (draftsOnly) void showOnlyDrafts(root);
    else void showText(root);
  },
);

watch([openedPlaces, listedComments], () => props.draftsOnly && markDraftPaths(), {
  flush: 'post',
});

// Once no draft is left, after a submit or the last delete, the text comes back.
watch(
  () => props.draftsOnly && !props.comments.some((comment) => comment.status === 'draft'),
  (nothingLeft) => nothingLeft && emit('showText'),
);

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  const root = container();
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('mouseup', onMouseUp);
  // On the conversation, not the document: iOS sends taps on plain text only to listeners
  // between the text and the document.
  root?.addEventListener('click', onClick);
  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('keydown', onEscape);
  resizeObserver = new ResizeObserver(scheduleMeasure);
  if (root) resizeObserver.observe(root);
  reanchor();
});

onBeforeUnmount(() => {
  stopJoining();
  clearTimeout(selectionTimer);
  document.removeEventListener('pointerdown', onPointerDown);
  document.removeEventListener('mouseup', onMouseUp);
  container()?.removeEventListener('click', onClick);
  highlightPicked(null);
  document.removeEventListener('selectionchange', onSelectionChange);
  document.removeEventListener('keydown', onEscape);
  closeAllPlaces();
  resizeObserver?.disconnect();
  visibilityObserver?.disconnect();
  cancelAnimationFrame(measureFrame);
  if ('highlights' in CSS) CSS.highlights.clear();
  const root = container();
  if (root) {
    root.classList.remove(draftsOnlyClass);
    clearDraftPaths(root);
  }
});

watch(
  () => [commentSignature(props.comments), anchorSignature(props.bookmarks), props.layoutKey],
  reanchor,
  { flush: 'post' },
);

let handledHash = '';
watch(
  [() => route.hash, anchors, bookmarkRanges],
  ([hash]) => {
    if (hash === handledHash) return;
    const ranges = hash.startsWith('#c-')
      ? anchors.value
      : hash.startsWith('#b-')
        ? bookmarkRanges.value
        : null;
    const range = ranges?.get(hash.slice(3));
    if (!range) return;
    if (hash.startsWith('#c-')) reveal(hash.slice(3), range);
    // A general comment quotes nothing: its card, listed under the message, is what to show.
    const card = range.collapsed
      ? layer.value?.parentElement?.querySelector<HTMLElement>(
          `.comment-card[data-comment-id="${hash.slice(3)}"]`,
        )
      : null;
    if (card) scrollToAndFlash(card);
    else scrollToRange(range);
    handledHash = hash;
    // So the same link scrolls there again the next time.
    void router.replace({ hash: '' }).then(() => (handledHash = ''));
  },
  { flush: 'post' },
);
</script>

<template>
  <div ref="layer" class="comment-layer">
    <svg class="comment-outlines" aria-hidden="true">
      <path
        v-for="outline in shownOutlines"
        :key="outline.comment.id"
        :d="outline.path"
        :class="[outlineKind(outline.comment), outline.comment.status]"
      />
    </svg>

    <Teleport v-for="place in openedPlaces" :key="place.key" :to="place.cardsMount">
      <template v-for="entry in placeEntries(place)" :key="entry.first.id">
        <ForkGroupCard
          v-if="entry.first.forkGroupId"
          :comments="entry.comments"
          closable
          @open="openSubmitted"
          @jump="(comment) => jumpToText(comment.id)"
          @close="closeCards(place, entry.comments)"
        />
        <CommentCard
          v-else
          :comment="entry.first"
          closable
          :show-quote="draftsOnly || place.apart"
          @open="openSubmitted"
          @jump="(comment) => jumpToText(comment.id)"
          @close="closeCards(place, entry.comments)"
        />
      </template>
    </Teleport>

    <Teleport
      v-for="group in listedComments"
      :key="group.messageId"
      :to="`#comments-${group.messageId}`"
      defer
    >
      <template v-for="entry in group.entries" :key="entry.first.id">
        <ForkGroupCard
          v-if="entry.first.forkGroupId"
          :comments="entry.comments"
          @open="openSubmitted"
          @jump="(comment) => scrollToComment(comment.id)"
        />
        <CommentCard
          v-else
          :comment="entry.first"
          @open="openSubmitted"
          @jump="scrollToComment(entry.first.id)"
        />
      </template>
    </Teleport>

    <Teleport :to="actionsPlace?.actionsMount" :disabled="!actionsPlace">
      <div
        v-if="actions && (commentable || playable || picked?.chip)"
        class="selection-actions"
        :class="{ 'in-opened': actionsPlace }"
        :style="
          actionsPlace
            ? undefined
            : { top: `${actions.buttonTop}px`, left: `${actions.buttonLeft}px` }
        "
      >
        <button
          v-if="commentable"
          type="button"
          class="comment-button"
          :aria-label="overlappedBookmark ? 'Remove bookmark' : 'Bookmark'"
          :title="overlappedBookmark ? 'Remove bookmark' : 'Bookmark this'"
          @pointerdown.prevent
          @mousedown.prevent
          @touchstart.prevent
          @pointerup="toggleBookmark"
          @click="toggleBookmark"
        >
          <MediaIcon :name="overlappedBookmark ? 'bookmarked' : 'bookmark'" />
        </button>
        <button
          v-if="picked"
          type="button"
          class="comment-button"
          :aria-label="copied ? 'Copied' : 'Copy this block'"
          :title="copied ? 'Copied' : 'Copy this block'"
          @pointerdown.prevent
          @mousedown.prevent
          @click="copyPicked"
        >
          <MediaIcon :name="copied ? 'check' : 'copy'" />
        </button>
        <button
          v-if="playable"
          type="button"
          class="comment-button play-button"
          :aria-label="pickedPlaying ? 'Pause' : 'Read aloud from here'"
          :title="pickedPlaying ? 'Pause' : 'Read aloud from here'"
          @pointerdown.prevent
          @mousedown.prevent
          @click="playPicked"
        >
          <MediaIcon :name="pickedPlaying ? 'pause' : 'play'" />
        </button>
        <button
          v-if="picked?.chip"
          ref="openChipButton"
          type="button"
          class="comment-button"
          :aria-label="`Open ${picked.chip.label}`"
          :title="`Open ${picked.chip.label}`"
          @pointerdown.prevent
          @mousedown.prevent
          @click="openChip"
        >
          <MediaIcon name="open" />
        </button>
        <button
          v-if="commentable"
          type="button"
          class="comment-button"
          :title="picked ? 'Comment on this block' : 'Comment on the selection'"
          @pointerdown.prevent
          @mousedown.prevent
          @touchstart.prevent
          aria-label="Comment"
          @pointerup="openEditor"
          @click="openEditor"
        >
          <MediaIcon name="comment" />
        </button>
      </div>
    </Teleport>

    <template v-for="editor in editors" :key="editor.key">
      <Teleport v-if="placeOfEditor(editor)" :to="placeOfEditor(editor)!.editorMount">
        <CommentEditor
          :exploration-id="explorationId"
          :view-fork-id="forkId"
          :message-id="editor.messageId"
          :anchor="editor.anchor"
          @created="(commentId) => (editor.commentId = commentId)"
          @close="(savedCommentId) => closeEditor(editor, savedCommentId)"
        />
      </Teleport>
    </template>
  </div>
</template>

<style scoped>
.comment-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.comment-layer > * {
  pointer-events: auto;
}

.comment-layer > .comment-outlines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}

.comment-outlines path {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.5;
  stroke-linejoin: round;
}

.comment-outlines .fork {
  stroke: var(--fork);
}

.comment-outlines .note {
  stroke: var(--note);
}

.comment-outlines .inline {
  stroke-dasharray: 4 3;
}

.comment-outlines .submitted {
  stroke: var(--text-muted);
  stroke-width: 1;
}

.selection-actions {
  position: absolute;
  z-index: 4;
  display: flex;
  gap: 0.4rem;
}

.selection-actions.in-opened {
  position: static;
  justify-content: flex-end;
  margin-bottom: 0.5rem;
}

.comment-button {
  display: inline-grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
}

.selection-actions:not(.in-opened) .comment-button {
  box-shadow: var(--shadow);
}

@media (pointer: coarse) {
  .comment-button {
    width: 2.75rem;
    height: 2.75rem;
  }

  .comment-button :deep(.media-icon) {
    width: 1.25rem;
    height: 1.25rem;
  }
}
</style>
