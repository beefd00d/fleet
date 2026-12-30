import { useEffect } from 'react';

const typedFields = new Set<HTMLInputElement | HTMLTextAreaElement>();
let holds = 0;

/** These say nothing about what was typed, or are in the address of the page. */
const typesWithoutText: readonly string[] = ['checkbox', 'radio', 'search'];

function rememberField({ target }: Event) {
  const isField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  if (isField && !typesWithoutText.includes(target.type)) typedFields.add(target);
}

export function watchTypedFields() {
  document.addEventListener('input', rememberField, { capture: true });
  return () => document.removeEventListener('input', rememberField, { capture: true });
}

/** Whether loading the page again would lose something that the owner has entered. */
export function isPageHeld(): boolean {
  for (const field of typedFields) {
    if (!field.isConnected) typedFields.delete(field);
  }
  return holds > 0 || [...typedFields].some(({ value }) => value !== '');
}

/** Keeps the page until the function that it returns is called. */
export function holdPage() {
  holds += 1;
  return () => {
    holds -= 1;
  };
}

/**
 * Keeps an update of Fleet from loading the page again by itself. Text in a field does that without it, so this is for
 * what no field shows, such as a choice or the earlier steps of a form.
 */
export function useHeldPage(isHeld = true) {
  useEffect(() => (isHeld ? holdPage() : undefined), [isHeld]);
}
