import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './database/connection';
import { setting } from './database/schema';

type Connection = Pick<Database, 'select' | 'insert'>;

/** Null when it was never saved, or was saved in a form that this version of Fleet does not know. */
export function readSavedSetting<Schema extends z.ZodType>(
  database: Connection,
  key: string,
  schema: Schema,
): z.infer<Schema> | null {
  const row = database.select({ value: setting.value }).from(setting).where(eq(setting.key, key)).get();
  const result = schema.safeParse(row?.value);
  return result.success ? result.data : null;
}

export function writeSavedSetting(database: Connection, key: string, value: unknown) {
  database
    .insert(setting)
    .values({ key, value })
    .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: new Date() } })
    .run();
}
