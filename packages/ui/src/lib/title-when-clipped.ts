import type { Directive } from 'vue';

// Checked when the pointer arrives rather than kept up to date, so a resized layout or a renamed
// fork needs no observer: the native tooltip reads the attribute after its own delay.
function showFullTextIfClipped(element: HTMLElement) {
  const clipped =
    element.scrollHeight > element.clientHeight + 1 ||
    element.scrollWidth > element.clientWidth + 1;
  const text = element.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  if (clipped && text) element.title = text;
  else element.removeAttribute('title');
}

const onPointerEnter = (event: PointerEvent) =>
  showFullTextIfClipped(event.currentTarget as HTMLElement);

// For text cut off by CSS (an ellipsis or a line clamp): hovering it shows the whole text.
export const vTitleWhenClipped: Directive<HTMLElement> = {
  mounted(element) {
    element.addEventListener('pointerenter', onPointerEnter);
  },
  beforeUnmount(element) {
    element.removeEventListener('pointerenter', onPointerEnter);
  },
};
