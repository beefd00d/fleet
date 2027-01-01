import { dayOf, startOfDay } from '../systemDetails/dayBounds';
import { getTimezone } from '../timezone';

export interface Period {
  start: Date;
  end: Date;
}

const firstDay = 1;
const millisecondsPerDay = 86_400_000;

/** The day on which the provider starts to count again in this month, or the last one of a shorter month. `month` is from 0, and can be out of the year. */
function findReset(year: number, month: number, resetDay: number, timezone: string): Date {
  const firstOfNextMonth = Date.UTC(year, month + 1, firstDay);
  const day = Math.min(resetDay, new Date(firstOfNextMonth - millisecondsPerDay).getUTCDate());
  return startOfDay(new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10), timezone);
}

/** The billing period that a moment is in. The calendar month while nobody knows the day of the reset. Days begin in the timezone of Fleet. */
export function findPeriod(moment: Date, resetDay: number | null): Period {
  const timezone = getTimezone();
  const day = resetDay ?? firstDay;
  const [year = 0, monthOfYear = 0] = dayOf(moment, timezone).split('-').map(Number);
  const month = monthOfYear - 1;
  const isAfterReset = findReset(year, month, day, timezone) <= moment;
  const startMonth = isAfterReset ? month : month - 1;
  return { start: findReset(year, startMonth, day, timezone), end: findReset(year, startMonth + 1, day, timezone) };
}
