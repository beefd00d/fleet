import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { correctedTimezoneSchema, type ChangeResult } from '../shared';
import type { Database } from './database/connection';
import { setting } from './database/schema';
import { recordEvent } from './events/events';
import { writeLog } from './log';
import { writeSavedSetting } from './savedSettings';
import { readDefaultTimezone } from './settings';
import { offsetMinutesAt } from './systemDetails/dayBounds';

const settingKey = 'timezone';
const savedSchema = z.object({ timezone: correctedTimezoneSchema });

/** Null when it cannot be read. The timezone of the installation counts then, so that no page depends on it. */
function parseSaved(text: string): string | null {
  try {
    return savedSchema.safeParse(JSON.parse(text)).data?.timezone ?? null;
  } catch {
    return null;
  }
}

let readText = (): string | undefined => undefined;
let known: { text: string | undefined; timezone: string } | undefined;

/** From now on `getTimezone` gives what is saved in this database. The process calls it once its tables exist. */
export function followSavedTimezone(database: Database) {
  const query = database
    .select({ text: sql<string>`${setting.value}` })
    .from(setting)
    .where(eq(setting.key, settingKey))
    .prepare();
  readText = () => query.get()?.text;
}

/**
 * In which the pages show times, and in which the owner enters them. It never decides when something happens: schedules, windows and billing periods are
 * in UTC. Read from the database each time, so that a change works at once in `web` and in the worker, which writes times into messages.
 */
export function getTimezone(): string {
  const text = readText();
  // Only reading is cheap. Checking a name takes longer than writing a time.
  if (!known || known.text !== text) {
    const saved = text === undefined ? null : parseSaved(text);
    known = { text, timezone: saved ?? readDefaultTimezone() };
    if (text !== undefined && !saved) {
      writeLog('warning', 'The saved timezone cannot be read', { used: known.timezone });
    }
  }
  return known.timezone;
}

/** How far that timezone is ahead of UTC. Schedules are shown and entered with the offset of now. */
export const readOffsetMinutes = (moment = new Date()): number => offsetMinutesAt(moment, getTimezone());

/** Changes only what the pages show. No schedule, billing period or job depends on it. */
export const saveTimezone = (database: Database, timezone: string, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = getTimezone();
      if (timezone === before) return { ok: true };
      writeSavedSetting(transaction, settingKey, { timezone });
      const message = `Timezone: from ${before} to ${timezone}`;
      recordEvent(transaction, { machineId: null, type: 'timezone_changed', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
