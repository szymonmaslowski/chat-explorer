<script setup lang="ts">
defineProps<{
  name:
    | 'play'
    | 'pause'
    | 'stop'
    | 'previous'
    | 'next'
    | 'chain'
    | 'expand'
    | 'shrink'
    | 'copy'
    | 'open'
    | 'check'
    | 'comment'
    | 'edit'
    | 'move'
    | 'trash'
    | 'grip'
    | 'fork'
    | 'send'
    | 'note'
    | 'to-end'
    | 'next-answer'
    | 'to-start'
    | 'unchain'
    | 'archive'
    | 'close'
    | 'unarchive'
    | 'back'
    | 'unread'
    | 'read'
    | 'bookmark'
    | 'bookmarked'
    | 'to-comment'
    | 'to-answer'
    | 'chevron-up'
    | 'chevron-down'
    | 'plus'
    | 'split'
    | 'eye'
    | 'categories'
    | 'list'
    | 'unchecked-first'
    | 'home'
    | 'graph'
    | 'board'
    | 'more'
    | 'code'
    | 'settings'
    | 'restart'
    | 'brief'
    | 'thread'
    | 'factory';
}>();
</script>

<template>
  <svg viewBox="0 0 24 24" aria-hidden="true" class="media-icon" :class="name">
    <path v-if="name === 'play'" d="M8 5v14l11-7z" />
    <path v-else-if="name === 'pause'" d="M7 5h4v14H7zM13 5h4v14h-4z" />
    <rect v-else-if="name === 'stop'" x="6" y="6" width="12" height="12" rx="1" />
    <path v-else-if="name === 'previous'" d="M6 5h2v14H6zM20 5v14L9 12z" />
    <path v-else-if="name === 'next'" d="M16 5h2v14h-2zM4 5v14l11-7z" />
    <path v-else-if="name === 'expand'" d="M14 4h6v6M20 4l-6 6M10 20H4v-6M4 20l6-6" />
    <path v-else-if="name === 'shrink'" d="M20 4l-6 6M14 5v5h5M4 20l6-6M10 19v-5H5" />
    <path
      v-else-if="name === 'copy'"
      d="M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"
    />
    <path v-else-if="name === 'check'" d="M4 12.5l5 5L20 6.5" />
    <path
      v-else-if="name === 'comment'"
      d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"
    />
    <path v-else-if="name === 'edit'" d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" />
    <path
      v-else-if="name === 'move'"
      d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM10 13h6M13 10l3 3-3 3"
    />
    <path v-else-if="name === 'trash'" d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
    <path v-else-if="name === 'grip'" d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
    <path
      v-else-if="name === 'fork'"
      d="M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9"
    />
    <path
      v-else-if="name === 'unchain'"
      d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1M4 4l16 16"
    />
    <path v-else-if="name === 'to-end'" d="M12 4v14M6 12l6 6 6-6M5 21h14" />
    <path v-else-if="name === 'next-answer'" d="M6 6l6 6 6-6M6 13l6 6 6-6" />
    <path v-else-if="name === 'to-start'" d="M12 20V6M6 12l6-6 6 6M5 3h14" />
    <path v-else-if="name === 'archive'" d="M4 5h16v4H4zM5 9v10h14V9M10 13h4" />
    <path v-else-if="name === 'close'" d="M6 6l12 12M18 6L6 18" />
    <path
      v-else-if="name === 'unarchive'"
      d="M4 5h16v4H4zM5 9v10h14V9M12 17v-5M9.5 14.5L12 12l2.5 2.5"
    />
    <path v-else-if="name === 'back'" d="M15 5l-7 7 7 7" />
    <circle v-else-if="name === 'unread'" cx="12" cy="12" r="4.5" />
    <circle v-else-if="name === 'read'" cx="12" cy="12" r="4.5" />
    <path v-else-if="name === 'note'" d="M5 4h14v10l-6 6H5zM13 20v-6h6M9 9h6M9 13h3" />
    <path v-else-if="name === 'brief'" d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h4" />
    <path v-else-if="name === 'thread'" d="M3 5h12v8H8l-3 3v-3H3zM9 13v3h7l3 3v-3h2V8h-6" />
    <path v-else-if="name === 'factory'" d="M3 21V11l5 3v-3l5 3v-3l5 3V4h3v17zM7 17h2M12 17h2" />
    <path
      v-else-if="name === 'bookmark' || name === 'bookmarked'"
      d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z"
    />
    <path v-else-if="name === 'send'" d="M3 11l18-8-8 18-2-8zM11 13l10-10" />
    <path v-else-if="name === 'to-comment' || name === 'open'" d="M7 17L17 7M9 7h8v8" />
    <path v-else-if="name === 'to-answer'" d="M7 7l10 10M17 9v8H9" />
    <path v-else-if="name === 'chevron-up'" d="M6 15l6-6 6 6" />
    <path v-else-if="name === 'chevron-down'" d="M6 9l6 6 6-6" />
    <path v-else-if="name === 'plus'" d="M12 5v14M5 12h14" />
    <path v-else-if="name === 'split'" d="M7 3v8a5 5 0 0 0 5 5h7M16 13l3 3-3 3" />
    <path v-else-if="name === 'home'" d="M3 11l9-8 9 8M5 9.5V20h5v-6h4v6h5V9.5" />
    <path
      v-else-if="name === 'settings'"
      d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4"
    />
    <path v-else-if="name === 'categories'" d="M4 5h7M7 10h13M7 14h13M7 18h13" />
    <path
      v-else-if="name === 'graph'"
      d="M4 9h5v6H4zM15 4h5v5h-5zM15 15h5v5h-5zM9 12h3M12 6.5v11M12 6.5h3M12 17.5h3"
    />
    <path v-else-if="name === 'board'" d="M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v6h-4z" />
    <path v-else-if="name === 'more'" d="M5 12h.01M12 12h.01M19 12h.01" />
    <path v-else-if="name === 'restart'" d="M4 12a8 8 0 1 0 2.34-5.66M4 4v4h4" />
    <path v-else-if="name === 'list'" d="M4 6h16M4 12h16M4 18h16" />
    <path v-else-if="name === 'code'" d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />
    <path
      v-else-if="name === 'unchecked-first'"
      d="M4 4h6v6H4zM14 7h6M5.5 17l1.5 1.5 3-3M14 17h6"
    />
    <path
      v-else-if="name === 'eye'"
      d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6z"
    />
    <path
      v-else
      d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"
    />
  </svg>
</template>

<style scoped>
.media-icon {
  width: 1rem;
  height: 1rem;
  fill: currentColor;
}

.media-icon.chain,
.media-icon.expand,
.media-icon.shrink,
.media-icon.copy,
.media-icon.check,
.media-icon.comment,
.media-icon.edit,
.media-icon.move,
.media-icon.trash,
.media-icon.grip,
.media-icon.fork,
.media-icon.send,
.media-icon.note,
.media-icon.to-end,
.media-icon.next-answer,
.media-icon.to-start,
.media-icon.unchain,
.media-icon.archive,
.media-icon.close,
.media-icon.unarchive,
.media-icon.back,
.media-icon.bookmark,
.media-icon.to-comment,
.media-icon.open,
.media-icon.to-answer,
.media-icon.chevron-up,
.media-icon.chevron-down,
.media-icon.plus,
.media-icon.split,
.media-icon.home,
.media-icon.settings,
.media-icon.read,
.media-icon.categories,
.media-icon.list,
.media-icon.unchecked-first,
.media-icon.graph,
.media-icon.board,
.media-icon.more,
.media-icon.code,
.media-icon.restart,
.media-icon.brief,
.media-icon.thread,
.media-icon.factory,
.media-icon.eye {
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}

.media-icon.grip,
.media-icon.more {
  stroke-width: 3.5;
}
</style>
