import { withPrefix } from '@shared/ids';
import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router';
import { holdScroll, releaseScrollHold } from './lib/hold-scroll';
import { pageScrollHeight, pageScrollTop, scrollPageTo } from './lib/page-scroll';
import { scrollTopAtStartOf } from './lib/reading-line';
import { whenWindowReady } from './composables/useMessageWindow';
import { whenActiveExplorationLoaded } from './stores/exploration';
import ExplorationsList from './views/ExplorationsList.vue';
import ForkMap from './views/ForkMap.vue';
import ForkView from './views/ForkView.vue';
import NotesView from './views/NotesView.vue';
import SettingsView from './views/SettingsView.vue';
import { forkPageView } from './lib/fork-page-view';

// A fork's Thread opens at its end, whether the page opens on it or switches to it from the Brief;
// the Brief opens at the top.
const showsThread = (route: RouteLocationNormalized) =>
  Boolean(route.meta.opensAtEnd) && forkPageView(route.query) === 'thread';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: ExplorationsList },
    { path: '/archived', component: ExplorationsList, props: { archived: true } },
    { path: '/e/:explorationId', component: ForkView, props: true, meta: { opensAtEnd: true } },
    {
      path: '/e/:explorationId/f/:forkId',
      component: ForkView,
      props: true,
      meta: { opensAtEnd: true },
    },
    {
      path: '/e/:explorationId/map',
      component: ForkMap,
      props: (route) => ({
        explorationId: route.params.explorationId,
        currentForkId: route.query.from,
      }),
    },
    { path: '/e/:explorationId/notes', component: NotesView, props: true },
    { path: '/e/:explorationId/settings', component: SettingsView, props: true },
    { path: '/e/:explorationId/f/:forkId/settings', component: SettingsView, props: true },
  ],
  async scrollBehavior(to, from, savedPosition) {
    const previousEntry = currentEntry;
    currentEntry = historyEntry();
    // Back, Forward, or a reload: the router passes a saved place only for those, but after a
    // reload it has none for an entry ahead, so the step is also known from the history.
    const returning = steppedThroughHistory || savedPosition !== null;
    steppedThroughHistory = false;
    // A new entry drops the ones it was ahead of: Forward can no longer reach them.
    if (!returning && currentEntry > previousEntry) forgetScrollTopsFrom(currentEntry);
    // While the page waits for content, the reader may already have gone elsewhere.
    const isStale = () => router.currentRoute.value.fullPath !== to.fullPath;
    // The page's own place is kept here; the router has only the window's.
    const savedTop = returning ? (savedScrollTop(currentEntry) ?? savedPosition?.top) : undefined;
    if (savedTop !== undefined) {
      await whenActiveExplorationLoaded();
      if (showsThread(to)) await whenWindowReady();
      if (!isStale()) scrollPageTo({ top: savedTop });
      return;
    }
    // Views scroll to `#m-`, `#c-` and `#n-` targets themselves once the content has rendered.
    if (to.hash) return;
    const toThread = showsThread(to);
    if (to.path === from.path && toThread === showsThread(from)) return;
    if (!toThread) {
      scrollPageTo({ top: 0 });
      return;
    }
    await whenActiveExplorationLoaded();
    await whenWindowReady();
    if (isStale()) return;
    const firstUnread = document.querySelector<HTMLElement>(
      '.message[data-unread], .update-group[data-unread]',
    );
    const target = firstUnread ? () => scrollTopAtStartOf(firstUnread) : pageScrollHeight;
    holdScroll(target);
    scrollPageTo({ top: target() });
  },
});

// The router restores only the window's place, and a fork's page scrolls its own area, so the
// place each history entry's page was left at is kept here, read from whatever scrolls it. It is
// kept for the tab's session, as the browser keeps the window's: Back after a reload, or after a
// page outside the app, finds it too.
const scrollTopsKey = 'chat-explorer:scroll-tops';
function readScrollTops(): Record<string, number> {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(scrollTopsKey) ?? '{}');
    return typeof stored === 'object' && stored !== null ? (stored as Record<string, number>) : {};
  } catch {
    return {};
  }
}
function writeScrollTops(tops: Record<string, number>) {
  try {
    sessionStorage.setItem(scrollTopsKey, JSON.stringify(tops));
  } catch {
    // Storage full or blocked: Back then opens the page as a new visit would.
  }
}
function saveScrollTop(entry: number) {
  writeScrollTops({ ...readScrollTops(), [entry]: pageScrollTop() });
}
function forgetScrollTopsFrom(entry: number) {
  const tops = readScrollTops();
  for (const key of Object.keys(tops)) if (Number(key) >= entry) delete tops[key];
  writeScrollTops(tops);
}
function savedScrollTop(entry: number) {
  const top = readScrollTops()[entry];
  return typeof top === 'number' ? top : undefined;
}
const historyEntry = (): number =>
  typeof window.history.state?.position === 'number' ? window.history.state.position : -1;
let currentEntry = historyEntry();
// The router's history reports only Back and Forward, the steps the browser makes, and does so
// before the navigation's scroll.
let steppedThroughHistory = false;
router.options.history.listen(() => (steppedThroughHistory = true));
// A step that fails, such as one a newer navigation cancels, never reaches the scroll.
router.afterEach((_to, _from, failure) => {
  if (failure) steppedThroughHistory = false;
});
router.beforeEach(() => saveScrollTop(currentEntry));
// A reload or a page outside the app runs no navigation guard.
window.addEventListener('pagehide', () => saveScrollTop(currentEntry));

// Only a new page ends a hold: a view clears its own `#c-` hash while its hold is still settling.
router.beforeEach((to, from) => {
  if (to.path !== from.path) releaseScrollHold();
});

// Links from before chat, fork and note ids had prefixes, in notes, messages and bookmarks, open
// the same page under the new ids.
router.beforeEach((to) => {
  const prefixed = {
    path: to.path
      .replace(/^\/e\/([^/]+)/, (_, id: string) => `/e/${withPrefix('chat', id)}`)
      .replace(/\/f\/([^/]+)$/, (_, id: string) => `/f/${withPrefix('fork', id)}`),
    hash: to.hash.replace(/^#n-(.+)$/, (_, id: string) => `#n-${withPrefix('note', id)}`),
    query:
      typeof to.query.from === 'string'
        ? { ...to.query, from: withPrefix('fork', to.query.from) }
        : to.query,
  };
  const unchanged =
    prefixed.path === to.path && prefixed.hash === to.hash && prefixed.query.from === to.query.from;
  if (unchanged) return;
  return { ...prefixed, replace: true };
});

// Links in answers and notes are plain anchors. One into the app opens in place: loading the page
// again would build the whole chat a second time, while Safari keeps the first for going back.
document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest('a') : null;
  if (!anchor || anchor.target || anchor.hasAttribute('download')) return;
  const url = new URL(anchor.href, location.href);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  event.preventDefault();
  void router.push(`${url.pathname}${url.search}${url.hash}`);
});

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
  if (event.key === '[') router.back();
  if (event.key === ']') router.forward();
});
