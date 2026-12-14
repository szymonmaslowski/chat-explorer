import { insertedAttribute } from '@shared/speech-blocks';
import type { Router } from 'vue-router';

// A click on a chip never goes anywhere by itself. It arms the chip: a button appears that opens
// what the chip names, and only that button navigates. In a message or a note the button joins the
// buttons of the section that holds the chip; elsewhere it sits right after the chip.

// A click with a modifier key held is the browser's, to open the chip in a new tab or window.
const modified = (event: Event) =>
  event instanceof MouseEvent && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export const chipAt = (event: Event) =>
  event.target instanceof Element && !modified(event)
    ? event.target.closest<HTMLAnchorElement>('a.ref-chip')
    : null;

export interface ChipTarget {
  href: string;
  label: string;
}

export function chipTarget(chip: HTMLAnchorElement): ChipTarget {
  return {
    href: chip.getAttribute('href') ?? '',
    label: chip.getAttribute('title') ?? chip.dataset.refId ?? 'the link',
  };
}

// A chip with keyboard focus pressed with Enter reports a click with no pointer.
export const clickedWithKeyboard = (event: MouseEvent) => event.detail === 0;

let armed: { chip: HTMLAnchorElement; button: HTMLButtonElement; stop: () => void } | null = null;

export function disarmChipInline() {
  if (!armed) return;
  armed.stop();
  armed.button.remove();
  armed.chip.classList.remove('ref-armed');
  armed = null;
}

const arrow =
  '<svg viewBox="0 0 24 24" aria-hidden="true" class="media-icon open"><path d="M7 17L17 7M9 7h8v8" /></svg>';

// For a chip that sits in no section: the button comes right after the chip, and goes when
// another chip is armed, when anything else is clicked, or on Escape.
export function armChipInline(event: MouseEvent, chip: HTMLAnchorElement, router: Router) {
  const again = armed?.chip === chip;
  disarmChipInline();
  if (again) return;
  const { href, label } = chipTarget(chip);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ref-go';
  button.setAttribute(insertedAttribute, '');
  button.setAttribute('aria-label', `Open ${label}`);
  button.title = `Open ${label}`;
  button.innerHTML = arrow;
  button.addEventListener('click', (click) => {
    click.stopPropagation();
    disarmChipInline();
    void router.push(href);
  });
  chip.after(button);
  chip.classList.add('ref-armed');
  const onClick = (click: Event) => {
    if (click === event) return;
    if (
      click.target instanceof Node &&
      (button.contains(click.target) || chip.contains(click.target))
    )
      return;
    disarmChipInline();
  };
  const onKey = (key: KeyboardEvent) => {
    if (key.key !== 'Escape') return;
    disarmChipInline();
    chip.focus();
  };
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  armed = {
    chip,
    button,
    stop: () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    },
  };
  if (clickedWithKeyboard(event)) button.focus();
}
