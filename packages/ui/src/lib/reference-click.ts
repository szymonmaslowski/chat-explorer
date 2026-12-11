import type { Router } from 'vue-router';

// A plain click on a chip goes there inside the app, with no reload. Opening it in a new tab, or
// copying its link, uses the chip's own address, which has no domain.
export function followReference(event: MouseEvent, router: Router) {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const chip = event.target instanceof Element ? event.target.closest('a.ref-chip') : null;
  const href = chip?.getAttribute('href');
  if (!href) return false;
  event.preventDefault();
  void router.push(href);
  return true;
}
