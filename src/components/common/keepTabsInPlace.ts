import type { MouseEvent } from 'react';

/**
 * Ant Design scrolls a tab into view when it gets the focus, which a mouse or finger gives before its click. On a phone the
 * click then lands beside the tab and opens nothing. The keyboard still moves the focus.
 */
export function keepTabsInPlace(event: MouseEvent) {
  if ((event.target as Element).closest('[role="tab"]')) event.preventDefault();
}
