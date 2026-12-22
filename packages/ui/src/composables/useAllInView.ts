import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { observePageContent, onPageScroll } from '../lib/page-scroll';

// Enough of a card to recognise it, or all of a card shorter than that.
const enoughPixels = 48;

// Whether every element with these ids shows between the sticky header and `bottomEdge`, the
// top of what covers the page from below. An element not on the page counts as out of view.
// The edge must not move with what this decides, or showing something above it would hide it again.
export function useAllInView(ids: Ref<string[]>, bottomEdge: () => HTMLElement | null) {
  const allInView = ref(false);
  let frame = 0;

  function measure() {
    frame = 0;
    if (ids.value.length === 0) {
      allInView.value = false;
      return;
    }
    const header = document.querySelector<HTMLElement>('[data-sticky-header]');
    const top = header ? header.getBoundingClientRect().bottom : 0;
    const edge = bottomEdge();
    const bottom = edge ? edge.getBoundingClientRect().top : window.innerHeight;
    allInView.value = ids.value.every((id) => {
      const element = document.getElementById(id);
      if (!element) return false;
      const box = element.getBoundingClientRect();
      const shown = Math.min(box.bottom, bottom) - Math.max(box.top, top);
      return shown >= Math.min(enoughPixels, box.height);
    });
  }

  function schedule() {
    if (frame === 0) frame = requestAnimationFrame(measure);
  }

  let observer: ResizeObserver | null = null;
  // A card can render without the page changing size, when the page already fills the screen.
  let mutations: MutationObserver | null = null;
  let stopScrollListening = () => {};
  onMounted(() => {
    stopScrollListening = onPageScroll(schedule);
    window.addEventListener('resize', schedule);
    observer = new ResizeObserver(schedule);
    observePageContent(observer);
    mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true });
    schedule();
  });
  onBeforeUnmount(() => {
    stopScrollListening();
    window.removeEventListener('resize', schedule);
    observer?.disconnect();
    mutations?.disconnect();
    if (frame !== 0) cancelAnimationFrame(frame);
  });
  watch(ids, () => void nextTick(schedule), { deep: true });

  return allInView;
}
