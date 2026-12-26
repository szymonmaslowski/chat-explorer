import { observePageContent, scrollPageTo } from './page-scroll';

const settleMs = 1_500;
const readerScrollEvents = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const;

let releaseCurrent = () => {};

// Comment cards, images and fonts still change the page's height after the first render, so the
// page keeps scrolling to its target until it settles or the reader scrolls. One hold at a time:
// a newer target replaces the older one.
export function holdScroll(target: () => number) {
  releaseCurrent();
  const observer = new ResizeObserver(() => scrollPageTo({ top: target() }));
  const release = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const type of readerScrollEvents) window.removeEventListener(type, release);
    if (releaseCurrent === release) releaseCurrent = () => {};
  };
  const timer = setTimeout(release, settleMs);
  for (const type of readerScrollEvents) window.addEventListener(type, release, { passive: true });
  observePageContent(observer);
  releaseCurrent = release;
}

// A hold aims at a place on the page it was made for, so leaving that page ends it.
export const releaseScrollHold = () => releaseCurrent();
