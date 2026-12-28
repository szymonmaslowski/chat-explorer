import { insertedAttribute } from '@shared/speech-blocks';
import type { Router } from 'vue-router';
import { copyToClipboard } from './clipboard';

// With a mouse or the keyboard, a click on a chip opens it at once, as on any link. A touch on a
// chip never goes anywhere by itself: it arms the chip, which shows two buttons at its right end,
// inside its border: one opens what it names, one copies its id. The touch is also a touch on
// whatever holds the chip, which does what it always does with one: a section of a message or a
// note shows its buttons.

// A click with a modifier key held is the browser's, to open the chip in a new tab or window.
const modified = (event: Event) =>
  event instanceof MouseEvent && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export const chipAt = (event: Event) =>
  event.target instanceof Element && !modified(event)
    ? event.target.closest<HTMLAnchorElement>('a.ref-chip')
    : null;

// The pointer of the latest press, for a click that does not say which pointer made it: some
// browsers send a plain mouse event, and a screen can have a touch panel and a trackpad at once.
let latestPointer = '';
document.addEventListener(
  'pointerdown',
  (press) => {
    latestPointer = press.pointerType;
  },
  true,
);

// A finger or a pen. A click with no keyboard behind it knows its pointer where the browser says;
// otherwise the pointer of the press that made it does.
export const touched = (event: MouseEvent) => {
  const pointer = event instanceof PointerEvent ? event.pointerType : latestPointer;
  return (
    (event instanceof PointerEvent || event.detail !== 0) &&
    (pointer === 'touch' || pointer === 'pen')
  );
};

let armed: {
  chip: HTMLAnchorElement;
  actions: HTMLElement;
  href: string;
  stop: () => void;
} | null = null;

// The buttons go in the chip's label, after the title, so the title is what gives way for them and a
// chip that wraps keeps them with its label. The label is hidden from assistive technology, since
// the chip's own name says what it holds; with buttons in it, it is not.
const labelOf = (chip: HTMLAnchorElement) => chip.querySelector<HTMLElement>('.ref-label') ?? chip;
// A click goes through every handler up to the document, and arms its chip once.
const armedBy = new WeakSet<Event>();

export const armedChip = () => armed?.chip ?? null;

// How far the armed chip's buttons stand out below the last line of a block, if the chip is in it:
// the block's own buttons go that much lower, so the two rows do not overlap.
export function armedChipClearance(block: Range) {
  if (!armed || !block.intersectsNode(armed.chip)) return 0;
  const bottoms = [...armed.actions.querySelectorAll('button')].map(
    (button) => button.getBoundingClientRect().bottom,
  );
  const rects = block.getClientRects();
  const lastLine = rects[rects.length - 1] ?? block.getBoundingClientRect();
  return Math.max(0, ...bottoms.map((bottom) => bottom - lastLine.bottom));
}

export function disarmChip() {
  if (!armed) return;
  armed.stop();
  armed.actions.remove();
  labelOf(armed.chip).setAttribute('aria-hidden', 'true');
  // The chip is a link again.
  armed.chip.setAttribute('href', armed.href);
  armed.chip.removeAttribute('role');
  armed.chip.classList.remove('ref-armed');
  armed = null;
}

const icon = (path: string) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" class="media-icon"><path d="${path}" /></svg>`;
const openIcon = icon('M7 17L17 7M9 7h8v8');
const copyIcon = icon(
  'M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
);
const checkIcon = icon('M4 12.5l5 5L20 6.5');
const failedIcon = icon('M6 6l12 12M18 6L6 18');
const shownForMs = 1500;
const screenMargin = 8;

// A chip deep in nested lists starts far to the right, and its minimum width could run past the
// screen's edge with its buttons: it is moved left, over the indent, by as much as it overruns.
function keepOnScreen(chip: HTMLAnchorElement) {
  chip.style.setProperty('--ref-shift', '0px');
  const box = chip.getBoundingClientRect();
  const overrun = box.right - (document.documentElement.clientWidth - screenMargin);
  const room = Math.max(0, box.left - screenMargin);
  chip.style.setProperty('--ref-shift', `${Math.min(Math.max(0, overrun), room)}px`);
}

// The page may be on a plain-HTTP address of the local network, where there is no clipboard API;
// the older way still copies there. Whether it did is told.
async function copyText(text: string) {
  try {
    await copyToClipboard({ plain: text });
    return true;
  } catch {}
  // Selecting the field takes the focus: the button that asked for the copy gets it back.
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.append(field);
  field.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {}
  field.remove();
  focused?.focus();
  return copied;
}

function button(name: string, label: string, icon: string, act: (event: Event) => void) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `ref-action ref-${name}`;
  element.setAttribute('aria-label', label);
  element.title = label;
  element.innerHTML = icon;
  element.addEventListener('click', (click) => {
    // The buttons sit inside the link: what they do is theirs alone.
    click.preventDefault();
    click.stopPropagation();
    act(click);
  });
  return element;
}

// A touch arms the chip, and a second touch on it lets it go. It also goes when anything else is
// touched, when another chip is armed, and on Escape, which gives the keyboard back to the chip.
// Any other click opens the chip.
export function armChip(event: MouseEvent, chip: HTMLAnchorElement, router: Router) {
  if (armedBy.has(event)) return;
  armedBy.add(event);
  if (!touched(event)) {
    disarmChip();
    void router.push(chip.getAttribute('href') ?? '');
    return;
  }
  const again = armed?.chip === chip;
  disarmChip();
  if (again) return;
  const href = chip.getAttribute('href') ?? '';
  const id = chip.dataset.refId ?? '';
  const label = chip.getAttribute('title') ?? id;
  const actions = document.createElement('span');
  actions.className = 'ref-actions';
  actions.setAttribute(insertedAttribute, '');
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  const copy = button('copy', `Copy ID ${id}`, copyIcon, async () => {
    const copied = await copyText(id);
    copy.innerHTML = copied ? checkIcon : failedIcon;
    copy.classList.toggle('failed', !copied);
    copy.setAttribute('aria-label', copied ? 'Copied' : `Could not copy ${id}`);
    copy.title = copy.getAttribute('aria-label')!;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copy.innerHTML = copyIcon;
      copy.classList.remove('failed');
      copy.setAttribute('aria-label', `Copy ID ${id}`);
      copy.title = `Copy ID ${id}`;
    }, shownForMs);
  });
  const open = button('open', `Open ${label}`, openIcon, () => {
    disarmChip();
    void router.push(href);
  });
  actions.append(open, copy);
  const holder = labelOf(chip);
  holder.removeAttribute('aria-hidden');
  holder.append(actions);
  // While armed the chip is a labelled group of buttons, not a link: a link with buttons inside it
  // would be interactive content inside interactive content, which assistive technology may not
  // reach into. Touching it does not go anywhere by itself anyway.
  chip.removeAttribute('href');
  chip.setAttribute('role', 'group');
  chip.classList.add('ref-armed');
  keepOnScreen(chip);
  // The page moves under the chip: a note opening, a card growing, the window turning.
  const onResize = () => keepOnScreen(chip);
  window.addEventListener('resize', onResize);
  const resizeObserver = new ResizeObserver(onResize);
  resizeObserver.observe(document.body);
  const onClick = (click: Event) => {
    if (click === event) return;
    if (click.target instanceof Node && chip.contains(click.target)) return;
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
    actions,
    href,
    stop: () => {
      window.removeEventListener('resize', onResize);
      resizeObserver.disconnect();
      chip.style.removeProperty('--ref-shift');
      clearTimeout(copiedTimer);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    },
  };
}
