import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { ChangeResult, FormChange } from '../shared';
import type { Database, Reader } from './database/connection';
import { setting } from './database/schema';

/** Null when it was never saved, or was saved in a format that this version of Fleet does not recognize. */
export function readSavedSetting<Schema extends z.ZodType>(
  database: Reader,
  key: string,
  schema: Schema,
): z.infer<Schema> | null {
  const row = database.select({ value: setting.value }).from(setting).where(eq(setting.key, key)).get();
  const result = schema.safeParse(row?.value);
  return result.success ? result.data : null;
}

export function writeSavedSetting(database: Pick<Database, 'insert'>, key: string, value: unknown) {
  database
    .insert(setting)
    .values({ key, value })
    .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
    .run();
}

/**
 * Saves what the owner entered, unless what the form was filled from has changed since. It needs no transaction around both, because only the
 * web process saves these values, and nothing here waits.
 */
export function saveFormChange<Value>(
  { seen, value }: FormChange<Value>,
  present: Value,
  save: (value: Value) => ChangeResult,
): ChangeResult {
  return isDeepStrictEqual(present, seen)
    ? save(value)
    : { ok: false, problem: 'This was changed after you opened the page. Reload the page' };
}
