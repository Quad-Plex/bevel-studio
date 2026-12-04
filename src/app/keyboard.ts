/**
 * True for a focused control that consumes typed text. Letter shortcuts (and
 * Ctrl+Z) must leave it alone; range sliders and checkboxes do not take typed
 * text, so they keep the view and selection shortcuts working.
 */
export function isTextEntry(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || !element.tagName) return false;
  if (element.isContentEditable) return true;
  if (element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') return true;
  if (element.tagName !== 'INPUT') return false;
  // Range sliders, checkboxes, radio buttons and buttons do not take typed text.
  const type = (element as HTMLInputElement).type;
  return type !== 'range' && type !== 'checkbox' && type !== 'radio' && type !== 'button';
}
