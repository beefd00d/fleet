import { z } from 'zod';
import type { Database, Reader } from '../database/connection';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

/** The item that is handled by itself when the list becomes empty. */
export const reservedNamesItem = 'reserved_names';

const skippedItemsKey = 'setup_skipped_items';
/** Texts and not the keys of the list, so that an item that another version has does not bring back all of them. */
const skippedItemsSchema = z.array(z.string());

type Writer = Reader & Pick<Database, 'insert'>;

export const readSkippedItems = (database: Reader): string[] =>
  readSavedSetting(database, skippedItemsKey, skippedItemsSchema) ?? [];

export const markItemSkipped = (database: Writer, key: string) =>
  writeSavedSetting(database, skippedItemsKey, [...new Set([...readSkippedItems(database), key])]);

/** Also when its keys are saved, so that an item that was skipped once still shows when it stops working later. */
export function bringItemBack(database: Writer, key: string) {
  const skipped = readSkippedItems(database);
  if (!skipped.includes(key)) return;
  writeSavedSetting(
    database,
    skippedItemsKey,
    skipped.filter((other) => other !== key),
  );
}
