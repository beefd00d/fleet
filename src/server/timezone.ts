import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { correctedTimezoneSchema, type ChangeResult } from '../shared';
import type { Database, Reader } from './database/connection';
import { setting } from './database/schema';
import { recordEvent } from './events/events';
import { writeLog } from './log';
import { writeSavedSetting } from './savedSettings';
import { readDefaultTimezone } from './settings';

const settingKey = 'timezone';
const mostEarlier = 20;
const savedSchema = z.object({
  timezone: correctedTimezoneSchema,
  /** Those before it, the oldest first. The schedules need the one in which the last run was. */
  earlier: z.array(z.object({ timezone: correctedTimezoneSchema, until: z.iso.datetime() })),
});

type Saved = z.infer<typeof savedSchema>;

const selectText = (database: Reader) =>
  database
    .select({ text: sql<string>`${setting.value}` })
    .from(setting)
    .where(eq(setting.key, settingKey));

/** Null when it cannot be read. The timezone of the installation counts then, so that no page and no task depends on it. */
function parseSaved(text: string): Saved | null {
  try {
    return savedSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

function readSaved(database: Reader): Saved | null {
  const row = selectText(database).get();
  return row ? parseSaved(row.text) : null;
}

let readText = (): string | undefined => undefined;
let known: { text: string | undefined; timezone: string } | undefined;

/** From now on `getTimezone` gives what is saved in this database. The process calls it once its tables exist. */
export function followSavedTimezone(database: Database) {
  const query = selectText(database).prepare();
  readText = () => query.get()?.text;
}

/**
 * How Fleet shows times and when its schedules run: what the owner saved, or else what the installer was told. Asked for every time that is shown and
 * read from the database each time, so that a change works at once in `web` and in the worker.
 */
export function getTimezone(): string {
  const text = readText();
  // Only reading is cheap. Checking a name takes longer than writing a time.
  if (!known || known.text !== text) {
    const saved = text === undefined ? null : parseSaved(text);
    known = { text, timezone: saved?.timezone ?? readDefaultTimezone() };
    if (text !== undefined && !saved) {
      writeLog('warning', 'The saved timezone cannot be read', { used: known.timezone });
    }
  }
  return known.timezone;
}

export interface TimezoneHistory {
  /** Null when the owner never changed it. */
  changedAt: Date | null;
  timezoneAt: (moment: Date) => string;
  /** All that Fleet had, the one that counts now first. */
  timezones: string[];
}

export function readTimezoneHistory(database: Reader): TimezoneHistory {
  const earlier = (readSaved(database)?.earlier ?? []).map((one) => ({
    timezone: one.timezone,
    until: new Date(one.until),
  }));
  return {
    changedAt: earlier.at(-1)?.until ?? null,
    timezoneAt: (moment) => earlier.find(({ until }) => until > moment)?.timezone ?? getTimezone(),
    timezones: [getTimezone(), ...earlier.toReversed().map(({ timezone }) => timezone)],
  };
}

export const saveTimezone = (database: Database, timezone: string, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = getTimezone();
      if (timezone === before) return { ok: true };
      const earlier = readSaved(transaction)?.earlier ?? [];
      const ended = { timezone: before, until: new Date().toISOString() };
      const value: Saved = { timezone, earlier: [...earlier, ended].slice(-mostEarlier) };
      writeSavedSetting(transaction, settingKey, value);
      const message = `Timezone: from ${before} to ${timezone}`;
      recordEvent(transaction, { machineId: null, type: 'timezone_changed', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
