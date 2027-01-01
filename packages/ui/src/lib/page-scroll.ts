import { nextTick } from 'vue';

// A fork's page scrolls only the area between its header and its reply box, so both stay put;
// other pages scroll as a whole. Everything that scrolls "the page" goes through here, so it moves
// whichever of the two the page shown has.
export const scrollAreaAttribute = 'data-scroll-area';

export const pageScroller = (): HTMLElement =>
  document.querySelector<HTMLElement>(`[${scrollAreaAttribute}]`) ?? document.documentElement;

// The scroll area, when the page has one: the root for observers that watch what comes into view.
export const scrollArea = () => document.querySelector<HTMLElement>(`[${scrollAreaAttribute}]`);

export const pageScrollTop = () => pageScroller().scrollTop;

export const pageScrollHeight = () => pageScroller().scrollHeight;

export const scrollPageTo = (options: ScrollToOptions) => pageScroller().scrollTo(options);

export const scrollPageBy = (options: ScrollToOptions) => pageScroller().scrollBy(options);

// The part of the screen the page's content scrolls through: the scroll area's box, or the
// window's.
export function pageViewport() {
  const area = scrollArea();
  if (!area) return { top: 0, height: window.innerHeight };
  const box = area.getBoundingClientRect();
  return { top: box.top, height: area.clientHeight };
}

// The reader's scrolling of the page, whichever element scrolls it. Scroll events do not bubble,
// so the listener catches them on their way down.
export function onPageScroll(listener: () => void) {
  const filtered = (event: Event) => {
    if (event.target === document || event.target === scrollArea()) listener();
  };
  window.addEventListener('scroll', filtered, { capture: true, passive: true });
  return () => window.removeEventListener('scroll', filtered, { capture: true });
}

// Watches the size of what the page scrolls. The window's content is the body; a scroll area
// keeps its own size while what is in it grows, so its children are watched instead.
export function observePageContent(observer: ResizeObserver) {
  observer.observe(document.body);
  for (const child of scrollArea()?.children ?? []) observer.observe(child);
}

// Within this of the end, the reader is at the newest and follows what comes.
const atEndWithinPx = 48;
const pageAtEnd = () => {
  const scroller = pageScroller();
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < atEndWithinPx;
};

export const scrollPageToEnd = () => scrollPageTo({ top: pageScroller().scrollHeight });

// Keeps the reader at the newest, as a list read oldest first has it, when a change comes while
// they are there.
export async function followingPageEnd(change: () => void) {
  const wasAtEnd = pageAtEnd();
  change();
  await nextTick();
  if (wasAtEnd) scrollPageToEnd();
}
