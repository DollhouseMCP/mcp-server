/** Keyboard behavior shared by the console shell and its lazy-loaded panels. */
export function plainKey(event) {
  return !event.defaultPrevented && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey;
}

export function modalOpen() {
  const dialogs = document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
  return [...dialogs].some(dialog => !dialog.closest('[hidden], [aria-hidden="true"], dialog:not([open])'));
}

export function shortcutAllowed(event) {
  if (!plainKey(event) || (event.shiftKey && event.key !== '?')) return false;
  const target = event.composedPath()[0] ?? event.target;
  return !target?.closest?.('input, textarea, select, [contenteditable]') && !target?.isContentEditable && !modalOpen();
}

// A single step cycles. Page jumps stop at the ends of the filtered buffer.
export function nextIndex(key, current, count, pageSize = 0) {
  if (!count) return -1;
  switch (key) {
    case 'Home': return 0;
    case 'End': return count - 1;
    case 'ArrowDown': case 'j': return (current + 1) % count;
    case 'ArrowUp': case 'k': return current <= 0 ? count - 1 : current - 1;
    case 'PageDown': return pageSize ? Math.min(current + pageSize, count - 1) : -1;
    case 'PageUp': return pageSize ? Math.max(current - pageSize, 0) : -1;
    default: return -1;
  }
}

export function focusItem(item) {
  item.focus({ preventScroll: true });
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  item.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
}

/** Keep native controls in charge of their own keys, including nested card actions. */
export function bindListKeys(list, search, move, restore) {
  let returnTo;
  search.setAttribute('aria-keyshortcuts', '/');
  search.addEventListener('blur', () => { returnTo = null; });
  search.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !plainKey(event) || modalOpen()) return;
    event.preventDefault();
    restore(returnTo);
  });
  document.addEventListener('keydown', event => {
    if (!list.isConnected || list.closest('[hidden]') || !shortcutAllowed(event)) return;
    if (event.key === '/') {
      event.preventDefault();
      returnTo = document.activeElement;
      search.focus();
      search.select();
      return;
    }
    if (event.key === 'j' || event.key === 'k' || list.contains(event.target)) move(event);
  });
}

/** Horizontal button groups retain native activation and skip unavailable choices. */
export function bindGroupKeys(group, selector) {
  group?.addEventListener('keydown', event => {
    if (!shortcutAllowed(event)) return;
    const buttons = [...group.querySelectorAll(selector)].filter(button => !button.hidden && !button.disabled);
    const current = buttons.indexOf(event.target);
    if (current < 0) return;
    const keys = { ArrowLeft: 'ArrowUp', ArrowRight: 'ArrowDown', Home: 'Home', End: 'End' };
    const next = nextIndex(keys[event.key], current, buttons.length);
    if (next < 0) return;
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  });
}

/** Wrap only at the boundaries. Leave ordinary Tab order and form behavior native. */
export function trapTab(event) {
  if (event.key !== 'Tab' || !plainKey(event)) return;
  const controls = [...event.currentTarget.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
    .filter(item => item.tabIndex >= 0 && !item.matches(':disabled, [type="hidden"]')
      && !item.closest('[hidden], [inert]') && item.checkVisibility?.() !== false);
  const current = controls.indexOf(document.activeElement);
  const boundary = event.shiftKey ? 0 : controls.length - 1;
  if (current >= 0 && current !== boundary) return;
  event.preventDefault();
  controls.at(event.shiftKey ? -1 : 0)?.focus();
}

/** Local listeners keep a nested confirmation from also dismissing its parent. */
export function bindDialogKeys(panel, dismiss) {
  panel.addEventListener('keydown', trapTab);
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !plainKey(event)) return;
    event.preventDefault();
    dismiss();
  });
}
