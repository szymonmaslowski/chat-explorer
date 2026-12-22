import { holdScroll } from './hold-scroll';
import { pageScrollTop, pageViewport, scrollArea, scrollPageTo } from './page-scroll';

const flashMs = 1_400;

// Not a smooth scroll: it is computed once, and cards, images and older messages that settle
// afterwards would leave it short of the target.
export function scrollToAndFlash(
  element: HTMLElement,
  align: 'center' | 'below-header' = 'center',
) {
  const target = () => {
    const { top, height } = element.getBoundingClientRect();
    const viewport = pageViewport();
    // A scroll area starts under the header; the window starts under the banners, behind it.
    if (align === 'below-header' && scrollArea()) {
      return Math.max(0, pageScrollTop() + top - viewport.top - 8);
    }
    if (align === 'below-header') {
      const header = document.querySelector<HTMLElement>('[data-sticky-header]');
      const banners = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--banner-height'),
      );
      const covered = (header?.offsetHeight ?? 0) + (banners || 0);
      return Math.max(0, pageScrollTop() + top - covered - 8);
    }
    return Math.max(0, pageScrollTop() + top - viewport.top - (viewport.height - height) / 2);
  };
  scrollPageTo({ top: target() });
  holdScroll(target);
  element.classList.add('flash');
  setTimeout(() => element.classList.remove('flash'), flashMs);
}
