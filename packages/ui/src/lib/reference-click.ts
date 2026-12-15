import type { Router } from 'vue-router';

// A click on a chip never goes anywhere by itself. It arms the chip: a button floats right under
// the chip, and only that button navigates. The click is also a click on whatever holds the chip,
// which does what it always does with one: a section of a message or a note shows its buttons.

// A click with a modifier key held is the browser's, to open the chip in a new tab or window.
const modified = (event: Event) =>
  event instanceof MouseEvent && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export const chipAt = (event: Event) =>
  event.target instanceof Element && !modified(event)
    ? event.target.closest<HTMLAnchorElement>('a.ref-chip')
    : null;

// A chip with keyboard focus pressed with Enter reports a click with no pointer.
const clickedWithKeyboard = (event: MouseEvent) => event.detail === 0;

let armed: { chip: HTMLAnchorElement; button: HTMLButtonElement; stop: () => void } | null = null;
// A click goes through every handler up to the document, and arms its chip once.
const armedBy = new WeakSet<Event>();

export const armedChip = () => armed?.chip ?? null;

export function disarmChip() {
  if (!armed) return;
  armed.stop();
  armed.button.remove();
  armed.chip.classList.remove('ref-armed');
  armed = null;
}

const arrow =
  '<svg viewBox="0 0 24 24" aria-hidden="true" class="media-icon open"><path d="M7 17L17 7M9 7h8v8" /></svg>';

const gap = 4;
const margin = 8;

// Under the line of the chip that was clicked, inside the page, whatever the layout does.
function place(chip: HTMLAnchorElement, button: HTMLButtonElement, clickY: number) {
  if (!chip.isConnected) return disarmChip();
  const rects = [...chip.getClientRects()];
  const rect = rects.find((box) => clickY >= box.top && clickY <= box.bottom) ?? rects[0];
  if (!rect) return;
  const left = Math.min(
    rect.left,
    document.documentElement.clientWidth - button.offsetWidth - margin,
  );
  button.style.top = `${rect.bottom + window.scrollY + gap}px`;
  button.style.left = `${Math.max(margin, left) + window.scrollX}px`;
}

// A second click on the armed chip lets it go. It also goes when anything else is clicked, when
// another chip is armed, and on Escape, which gives the keyboard back to the chip.
export function armChip(event: MouseEvent, chip: HTMLAnchorElement, router: Router) {
  if (armedBy.has(event)) return;
  armedBy.add(event);
  const again = armed?.chip === chip;
  disarmChip();
  if (again) return;
  const href = chip.getAttribute('href') ?? '';
  const label = chip.getAttribute('title') ?? chip.dataset.refId ?? 'the link';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ref-go';
  button.setAttribute('aria-label', `Open ${label}`);
  button.title = `Open ${label}`;
  button.innerHTML = arrow;
  button.addEventListener('click', (click) => {
    click.stopPropagation();
    disarmChip();
    void router.push(href);
  });
  document.body.append(button);
  chip.classList.add('ref-armed');
  const replace = () => place(chip, button, event.clientY);
  replace();
  // The page can move under the button: a note opening, a card growing, the window turning.
  const resizeObserver = new ResizeObserver(replace);
  resizeObserver.observe(document.body);
  const onClick = (click: Event) => {
    if (click === event) return;
    if (
      click.target instanceof Node &&
      (button.contains(click.target) || chip.contains(click.target))
    )
      return;
    disarmChip();
  };
  const onKey = (key: KeyboardEvent) => {
    if (key.key !== 'Escape') return;
    disarmChip();
    chip.focus();
  };
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  armed = {
    chip,
    button,
    stop: () => {
      resizeObserver.disconnect();
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    },
  };
  if (clickedWithKeyboard(event)) button.focus();
}
