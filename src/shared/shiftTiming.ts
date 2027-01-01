import {
  describeTiming,
  formatMinuteOfDay,
  latestDayOfMonth,
  readCronExpression,
  toCronExpression,
  type CalendarChoice,
  type Timing,
} from './schedules';

// Schedules are in UTC. The owner reads and enters them in the timezone that they chose, with the offset that it has now.

const minutesPerDay = 24 * 60;

export const wrapMinutes = (minutes: number) => ((minutes % minutesPerDay) + minutesPerDay) % minutesPerDay;

/** The day before or after. Null for one that not every month has: the 29th, or the one before the last. */
function shiftDays(choice: CalendarChoice, days: number): CalendarChoice | null {
  if (days === 0 || choice.every === 'day') return choice;
  const daysOfWeek = 7;
  if (choice.every === 'week') return { every: 'week', weekday: (choice.weekday + days + daysOfWeek) % daysOfWeek };
  const { day } = choice;
  if (day === 'last') return days === 1 ? { every: 'month', day: 1 } : null;
  if (days === -1 && day === 1) return { every: 'month', day: 'last' };
  return day + days > latestDayOfMonth ? null : { every: 'month', day: day + days };
}

/**
 * The same schedule with its times later by these minutes, at most by a day. Its day moves too when that goes over midnight. Null for one
 * that cannot be written like that, and for a cron expression that is none of the plain choices.
 */
export function shiftTiming(timing: Timing, minutes: number): Timing | null {
  const { cronExpression, windowStart, windowEnd } = timing;
  const shifted = {
    ...timing,
    windowStart: windowStart === null ? null : wrapMinutes(windowStart + minutes),
    windowEnd: windowEnd === null ? null : wrapMinutes(windowEnd + minutes),
  };
  if (cronExpression === null) return shifted;
  const calendar = readCronExpression(cronExpression);
  if (!calendar) return null;
  const minuteOfDay = calendar.minuteOfDay + minutes;
  const choice = shiftDays(calendar.choice, Math.floor(minuteOfDay / minutesPerDay));
  return choice && { ...shifted, cronExpression: toCronExpression(choice, wrapMinutes(minuteOfDay)) };
}

/** For a text that is saved. It stays true when the owner chooses another timezone. */
export const describeInUtc = (timing: Timing) =>
  timing.cronExpression === null && timing.windowStart === null
    ? describeTiming(timing)
    : `${describeTiming(timing)} (UTC)`;

/** In the timezone that is this far ahead of UTC now. In UTC, and saying so, when it cannot be written in that timezone. */
export function describeShown(timing: Timing, offsetMinutes: number): string {
  const shown = shiftTiming(timing, offsetMinutes);
  return shown ? describeTiming(shown) : describeInUtc(timing);
}

const readTimeOfDay = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

/** For a time such as 03:40 that comes every day. */
export const shiftTimeOfDay = (time: string, minutes: number) =>
  formatMinuteOfDay(wrapMinutes(readTimeOfDay(time) + minutes));
