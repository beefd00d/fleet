import { z } from 'zod';
import { addressFamilies, idSchema, type PlaceResult } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const settingKey = 'uptime_exclusions';
const exclusionSchema = z.object({ machineId: idSchema, family: z.enum(addressFamilies), reason: z.string() });
/** By monitor: the places that can never check it, and why. They have no results, so the page reads it here. */
const exclusionsSchema = z.record(z.string(), z.array(exclusionSchema));
export type Exclusions = z.infer<typeof exclusionsSchema>;

export const readExclusions = (database: Reader): Exclusions =>
  readSavedSetting(database, settingKey, exclusionsSchema) ?? {};

/** Writes only what has changed, because this runs every 30 seconds. Forgets monitors that are gone. */
export function saveExclusions(
  transaction: Pick<Database, 'insert' | 'select'>,
  results: ReadonlyMap<string, readonly PlaceResult[]>,
  monitorIds: ReadonlySet<string>,
) {
  const before = readExclusions(transaction);
  const after: Exclusions = Object.fromEntries(Object.entries(before).filter(([id]) => monitorIds.has(id)));
  for (const [id, found] of results) {
    const excluded = found
      .filter(({ excludedBy }) => excludedBy !== null)
      .map(({ machineId, family, error }) => ({ machineId, family, reason: error ?? '' }));
    if (excluded.length > 0) after[id] = excluded;
    else delete after[id];
  }
  if (JSON.stringify(after) !== JSON.stringify(before)) writeSavedSetting(transaction, settingKey, after);
}
