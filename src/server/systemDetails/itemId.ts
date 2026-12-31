import type { ListPart } from './parts';

/** What stays the same when an item of a list changes. `saveSystemDetails` gives `copy` to a second item with the same ID. */
export const itemId = (part: ListPart, item: object): string =>
  'copy' in item ? `${part.id(item)} ${String(item.copy)}` : part.id(item);
