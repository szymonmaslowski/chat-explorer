import { nextTick, useTemplateRef, watch } from 'vue';
import { usePopover } from './usePopover';

// A popover with `role="menu"`, keyboard-ready as that role promises: focus goes to the first item
// on opening and back to the button on closing, the arrow keys move between items, and tabbing
// out closes it. The arguments name the template refs of the element holding both, the button and
// the menu.
export function useMenu(rootRef: string, buttonRef: string, menuRef: string) {
  const { open, closeOnEscape } = usePopover(rootRef);
  const button = useTemplateRef<HTMLButtonElement>(buttonRef);
  const menu = useTemplateRef<HTMLElement>(menuRef);
  const items = () => [
    ...(menu.value?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []),
  ];

  watch(open, async (isOpen) => {
    if (!isOpen) return;
    await nextTick();
    items()[0]?.focus();
  });

  function close() {
    open.value = false;
    button.value?.focus();
  }

  function closeOnEscapeKey(event: KeyboardEvent) {
    if (!open.value) return;
    closeOnEscape(event);
    button.value?.focus();
  }

  function moveFocus(step: number) {
    const all = items();
    const current = all.indexOf(document.activeElement as HTMLElement);
    all[(current + step + all.length) % all.length]?.focus();
  }

  // Tabbing out of the menu closes it, as a tap outside does.
  function closeOnFocusOut(event: FocusEvent) {
    const next = event.relatedTarget;
    if (next instanceof Node && !menu.value?.parentElement?.contains(next)) open.value = false;
  }

  return { open, close, closeOnEscapeKey, moveFocus, closeOnFocusOut };
}
