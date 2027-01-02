import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  describeInUtc,
  describeTiming,
  shiftTiming,
  taskDefinitions,
  wrapMinutes,
  type TaskKey,
  type Timing,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { schedule, trafficPeriod } from '../database/schema';
import { isDiskFull } from '../disk';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { dayOf } from '../systemDetails/dayBounds';
import { readDefaultTimezone } from '../settings';
import { getTimezone, readOffsetMinutes } from '../timezone';
import { readFirstSchedule } from './firstSchedules';

const settingKey = 'schedules_in_utc';
const minutesPerHour = 60;
const hoursPerDay = 24;
const minutesPerDay = hoursPerDay * minutesPerHour;
const daysPerWeek = 7;

/**
 * Once for a database: schedules and billing periods from before were in the timezone of Fleet. With the offset of now, so that the next runs stay
 * where they are. A backup that is older gets it again when it is put back, because the mark is in the database.
 */
export function keepSchedulesInUtc(database: Database, now = new Date()) {
  // Before the transaction too: SQLite refuses to begin one that may write on the copy of a full disk, and Fleet has to start there.
  if (isConverted(database)) return;
  database.transaction(
    (transaction) => {
      if (isConverted(transaction)) return;
      convertSchedules(transaction, now);
      convertPeriods(transaction);
      writeSavedSetting(transaction, settingKey, true);
    },
    { behavior: 'immediate' },
  );
}

/** For `web`, which has to start and show pages on a full disk. The worker starts no task before it has converted them itself. */
export function keepSchedulesInUtcWhenPossible(database: Database) {
  try {
    keepSchedulesInUtc(database);
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    writeLog(
      'warning',
      'The disk is full, so the schedules are not in UTC yet. The worker converts them when there is space',
    );
  }
}

const isConverted = (database: Reader) => Boolean(readSavedSetting(database, settingKey, z.literal(true)));

const timingOf = ({ intervalSeconds, cronExpression, windowStart, windowEnd }: Timing): Timing => ({
  intervalSeconds,
  cronExpression,
  windowStart,
  windowEnd,
});
const isSame = (first: Timing, second: Timing) => JSON.stringify(timingOf(first)) === JSON.stringify(timingOf(second));

function convertSchedules(transaction: Transaction, now: Date) {
  const offset = readOffsetMinutes(now);
  // The first schedules are times of the installation. With another timezone they ran at other moments, which the owner has seen on the page.
  const keepsFirst = getTimezone() === readDefaultTimezone();
  for (const row of transaction.select().from(schedule).all()) {
    const taskKey = row.taskKey as TaskKey;
    const definition = taskDefinitions[taskKey] as (typeof taskDefinitions)[TaskKey] | undefined;
    const before = timingOf(row);
    const moved = moveTiming(before, -offset);
    const isFirst = keepsFirst && definition !== undefined && isSame(before, definition.first);
    const after = isFirst ? timingOf(readFirstSchedule(taskKey)) : moved.timing;
    // One that means the same as before counts from the same run. Another one counts as changed, so that no daily summary comes twice.
    // In summer, when the first schedules move by an hour, the backup can: half of its shortest pause is only 30 minutes.
    const updatedAt = moved.isExact && isSame(after, moved.timing) ? row.updatedAt : now;
    transaction
      .update(schedule)
      .set({ ...after, updatedAt })
      .where(eq(schedule.id, row.id))
      .run();
    if (isFirst || moved.isExact) continue;
    recordEvent(transaction, {
      machineId: row.machineId,
      type: 'schedule_changed',
      message: `Schedules are now kept in UTC, and the schedule of "${definition?.title ?? taskKey}" could not be converted exactly. Check it: ${describeTiming(before)} (${getTimezone()}) → ${describeInUtc(after)}`,
      actor: 'fleet',
    });
  }
}

interface Moved {
  timing: Timing;
  /** False when it runs at another time or on another day now. */
  isExact: boolean;
}

function moveTiming(timing: Timing, minutes: number): Moved {
  const exact = minutes === 0 ? timing : shiftTiming(timing, minutes);
  if (exact) return { timing: exact, isExact: true };
  const moved = moveExpression(timing.cronExpression ?? '', minutes);
  if (!moved) return { timing, isExact: false };
  const move = (minuteOfDay: number | null) => (minuteOfDay === null ? null : wrapMinutes(minuteOfDay + minutes));
  const window = { windowStart: move(timing.windowStart), windowEnd: move(timing.windowEnd) };
  return { timing: { ...timing, ...window, cronExpression: moved.expression }, isExact: moved.isExact };
}

const isAny = (field: string) => field === '*' || field === '?';
const sorted = (values: Iterable<number>) => [...new Set(values)].toSorted((first, second) => first - second);

/** For one that is none of the plain choices. When this gives something, the time of day is right, and the day too when `isExact`. */
function moveExpression(expression: string, minutes: number): { expression: string; isExact: boolean } | null {
  const fields = expression.trim().split(/\s+/);
  const [minuteField = '', hourField = '', dayField = '', monthField = '', weekdayField = ''] = fields;
  const minutesOfHour = listValues(minuteField, minutesPerHour - 1);
  const hours = listValues(hourField, hoursPerDay - 1);
  if (!minutesOfHour || !hours) return null;
  const movedMinutes = sorted(minutesOfHour.map((minute) => wrapMinutes(minute + minutes) % minutesPerHour));
  const isEveryDay = isAny(dayField) && monthField === '*';
  const isAnyDay = isEveryDay && isAny(weekdayField);
  // Such as every 15 minutes, in a timezone that is some of them ahead.
  if (isAnyDay && hours.length === hoursPerDay && String(movedMinutes) === String(minutesOfHour)) {
    return { expression, isExact: true };
  }
  const [firstMinute = 0, ...otherMinutes] = minutesOfHour;
  const isOneMinute = otherMinutes.length === 0;
  // Several minutes can only move together when they stay in their hour.
  if (!isOneMinute && minutes % minutesPerHour !== 0) return null;
  const moments = hours.map((hour) => hour * minutesPerHour + firstMinute + minutes);
  const movedHours = sorted(moments.map((moment) => Math.floor(wrapMinutes(moment) / minutesPerHour)));
  const time = [
    isOneMinute ? wrapMinutes(firstMinute + minutes) % minutesPerHour : minuteField,
    movedHours.length === hoursPerDay ? '*' : movedHours.join(','),
  ].join(' ');
  const [days = 0, ...otherDays] = sorted(moments.map((moment) => Math.floor(moment / minutesPerDay)));
  const staysOnDay = days === 0 && otherDays.length === 0;
  const weekdays = listValues(weekdayField, daysPerWeek);
  if (!staysOnDay && isEveryDay && !isAnyDay && otherDays.length === 0 && weekdays) {
    const moved = sorted(weekdays.map((weekday) => (weekday + days + daysPerWeek) % daysPerWeek));
    return { expression: `${time} * * ${moved.join(',')}`, isExact: true };
  }
  return {
    expression: [time, dayField, monthField, weekdayField].join(' '),
    isExact: staysOnDay || isAnyDay,
  };
}

const fieldPart = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

/** The values of a field of a cron expression. Null for one that is written in another way, such as with names. */
function listValues(field: string, last: number): number[] | null {
  const values: number[] = [];
  for (const part of field.split(',')) {
    const match = fieldPart.exec(part);
    if (!match) return null;
    const [, from, to, step = '1'] = match;
    const first = Number(from ?? 0);
    const isOne = from !== undefined && to === undefined && !part.includes('/');
    const end = isOne ? first : Number(to ?? last);
    if (end > last || Number(step) === 0) return null;
    for (let value = first; value <= end; value += Number(step)) values.push(value);
  }
  return values.length > 0 ? sorted(values) : null;
}

/** They began and ended at midnight in the timezone of Fleet. Left like that, the running one would be added to the one that begins in UTC. */
function convertPeriods(transaction: Transaction) {
  const timezone = getTimezone();
  const toUtc = (moment: Date) => new Date(`${dayOf(moment, timezone)}T00:00:00Z`);
  for (const { id, periodStart, periodEnd } of transaction.select().from(trafficPeriod).all()) {
    const values = { periodStart: toUtc(periodStart), periodEnd: toUtc(periodEnd) };
    if (values.periodStart < values.periodEnd) {
      transaction.update(trafficPeriod).set(values).where(eq(trafficPeriod.id, id)).run();
    }
  }
}
