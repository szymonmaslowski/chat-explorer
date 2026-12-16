import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue';

interface Area {
  top: number;
  bottom: number;
  left: number;
  width: number;
}

// The free space between the sticky header and the dock, or down to the bottom of the screen for
// the dock itself, inside the column that holds the conversation: the columns beside it have their
// own headers and stay visible. A phone keyboard shrinks the visual viewport, so the area stays
// above it.
export function useExpandedArea(
  expanded: Ref<boolean>,
  options: { coverDock: boolean; marginPx: number },
) {
  const area = ref<Area | null>(null);

  const mainColumn = () => document.querySelector('.main-column') ?? document;

  function measure() {
    const column = mainColumn();
    const columnRect = column instanceof Element ? column.getBoundingClientRect() : undefined;
    const header = column.querySelector('[data-sticky-header]')?.getBoundingClientRect();
    const dock = column.querySelector('[data-dock]')?.getBoundingClientRect();
    const viewport = window.visualViewport;
    const visibleTop = viewport?.offsetTop ?? 0;
    const visibleBottom = visibleTop + (viewport?.height ?? window.innerHeight);
    const bottom = options.coverDock || !dock ? visibleBottom : dock.top;
    area.value = {
      top: Math.max(header?.bottom ?? 0, visibleTop),
      bottom: Math.min(bottom, visibleBottom),
      left: dock?.left ?? columnRect?.left ?? 0,
      width: dock?.width ?? columnRect?.width ?? document.documentElement.clientWidth,
    };
  }

  const resizeObserver = new ResizeObserver(measure);
  const viewportEvents = ['resize', 'scroll'] as const;

  function start() {
    measure();
    const column = mainColumn();
    for (const selector of ['[data-sticky-header]', '[data-dock]']) {
      const element = column.querySelector(selector);
      if (element) resizeObserver.observe(element);
    }
    if (column instanceof Element) resizeObserver.observe(column);
    for (const event of viewportEvents) {
      window.addEventListener(event, measure, { passive: true });
      window.visualViewport?.addEventListener(event, measure);
    }
  }

  function stop() {
    resizeObserver.disconnect();
    for (const event of viewportEvents) {
      window.removeEventListener(event, measure);
      window.visualViewport?.removeEventListener(event, measure);
    }
    area.value = null;
  }

  watch(expanded, (isExpanded) => (isExpanded ? start() : stop()), { immediate: true });
  onBeforeUnmount(stop);

  return computed(() => {
    if (!expanded.value || !area.value) return null;
    const { top, bottom, left, width } = area.value;
    const margin = options.marginPx;
    return {
      position: 'fixed' as const,
      top: `${top + margin}px`,
      left: `${left}px`,
      width: `${width}px`,
      height: `${Math.max(bottom - top - 2 * margin, 0)}px`,
    };
  });
}
