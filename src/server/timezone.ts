import { eq } from 'drizzle-orm';
import { timezoneSchema, toCurrentTimezone, type ChangeResult } from '../shared';
import type { Database, Reader } from './database/connection';
import { setting } from './database/schema';
import { recordEvent } from './events/events';
import { writeSavedSetting } from './savedSettings';
import { readDefaultTimezone } from './settings';

const settingKey = 'timezone';

const selectSaved = (database: Reader) =>
  database.select({ value: setting.value }).from(setting).where(eq(setting.key, settingKey));

let readSaved = (): unknown => undefined;
let known: { saved: unknown; timezone: string } | undefined;

/** From now on `getTimezone` gives what is saved in this database. The process calls it once its tables exist. */
export function followSavedTimezone(database: Database) {
  const query = selectSaved(database).prepare();
  readSaved = () => query.get()?.value;
}

/**
 * How Fleet shows times and when its schedules run: what the owner saved, or else what the installer was told. Asked for every time that is shown and
 * read from the database each time, so that a change works at once in `web` and in the worker.
 */
export function getTimezone(): string {
  const saved = readSaved();
  // Only reading is cheap. Checking a name takes longer than writing a time.
  if (known?.saved !== saved || !known) {
    known = { saved, timezone: toCurrentTimezone(timezoneSchema.safeParse(saved).data ?? readDefaultTimezone()) };
  }
  return known.timezone;
}

/** Null when the owner never changed it. */
export const readTimezoneChange = (database: Reader): Date | null =>
  database.select({ changedAt: setting.updatedAt }).from(setting).where(eq(setting.key, settingKey)).get()?.changedAt ??
  null;

export const saveTimezone = (database: Database, timezone: string, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = getTimezone();
      // The moment of the last change counts for the schedules, so saving the same one again must not move it.
      if (timezone === before) return { ok: true };
      writeSavedSetting(transaction, settingKey, timezone);
      const message = `Timezone: from ${before} to ${timezone}`;
      recordEvent(transaction, { machineId: null, type: 'timezone_changed', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
