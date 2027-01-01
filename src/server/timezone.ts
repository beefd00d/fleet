import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { timezoneSchema, toCurrentTimezone, type ChangeResult } from '../shared';
import type { Database, Reader } from './database/connection';
import { setting } from './database/schema';
import { recordEvent } from './events/events';
import { readSavedSetting, writeSavedSetting } from './savedSettings';
import { readDefaultTimezone } from './settings';

const settingKey = 'timezone';
const mostEarlier = 20;
const savedSchema = z.object({
  timezone: timezoneSchema,
  /** Those before it, the oldest first. The schedules need the one in which the last run was. */
  earlier: z.array(z.object({ timezone: timezoneSchema, until: z.iso.datetime() })),
});

let readSaved = (): string | undefined => undefined;
let known: { saved: string | undefined; timezone: string } | undefined;

/** From now on `getTimezone` gives what is saved in this database. The process calls it once its tables exist. */
export function followSavedTimezone(database: Database) {
  const query = database
    .select({ text: sql<string>`${setting.value}` })
    .from(setting)
    .where(eq(setting.key, settingKey))
    .prepare();
  readSaved = () => query.get()?.text;
}

function parseSaved(text: string | undefined): string | undefined {
  const saved = text === undefined ? undefined : savedSchema.safeParse(JSON.parse(text)).data;
  return saved?.timezone;
}

/**
 * How Fleet shows times and when its schedules run: what the owner saved, or else what the installer was told. Asked for every time that is shown and
 * read from the database each time, so that a change works at once in `web` and in the worker.
 */
export function getTimezone(): string {
  const saved = readSaved();
  // Only reading is cheap. Checking a name takes longer than writing a time.
  if (!known || known.saved !== saved) {
    known = { saved, timezone: toCurrentTimezone(parseSaved(saved) ?? readDefaultTimezone()) };
  }
  return known.timezone;
}

export interface TimezoneHistory {
  /** Null when the owner never changed it. */
  changedAt: Date | null;
  timezoneAt: (moment: Date) => string;
}

export function readTimezoneHistory(database: Reader): TimezoneHistory {
  const earlier = (readSavedSetting(database, settingKey, savedSchema)?.earlier ?? []).map((one) => ({
    timezone: one.timezone,
    until: new Date(one.until),
  }));
  return {
    changedAt: earlier.at(-1)?.until ?? null,
    timezoneAt: (moment) => earlier.find(({ until }) => until > moment)?.timezone ?? getTimezone(),
  };
}

export const saveTimezone = (database: Database, chosen: string, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const timezone = toCurrentTimezone(chosen);
      const before = getTimezone();
      if (timezone === before) return { ok: true };
      const earlier = readSavedSetting(transaction, settingKey, savedSchema)?.earlier ?? [];
      const ended = { timezone: before, until: new Date().toISOString() };
      const value: z.infer<typeof savedSchema> = { timezone, earlier: [...earlier, ended].slice(-mostEarlier) };
      writeSavedSetting(transaction, settingKey, value);
      const message = `Timezone: from ${before} to ${timezone}`;
      recordEvent(transaction, { machineId: null, type: 'timezone_changed', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
