import { diagnosticPeriods, type DiagnosticPeriod, type TimeAxis } from '../../shared';
import { addDays, dayOf, startOfDay } from '../systemDetails/dayBounds';
import { getTimezone } from '../timezone';
import { dayMilliseconds } from './readDiagnostics';

const minute = 60_000;
const hour = 60 * minute;

/** How long the parts are of which a graph shows only the highest value: about 300 for each period, one for each pixel of a phone. */
export const partMilliseconds: Readonly<Record<DiagnosticPeriod, number>> = {
  day: 5 * minute,
  week: 30 * minute,
  month: 2 * hour,
  quarter: 6 * hour,
};

const hoursBetweenTicks = 3;
const daysBetweenTicks: Readonly<Record<Exclude<DiagnosticPeriod, 'day'>, number>> = { week: 1, month: 5, quarter: 14 };

/** From `until` back, with marks at round times of the timezone that the owner chose. */
export function readTimeAxis(period: DiagnosticPeriod, until: number): TimeAxis {
  const since = until - diagnosticPeriods[period] * dayMilliseconds;
  const timeZone = getTimezone();
  const hourFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', timeZone });
  const dayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone });
  const ticks: TimeAxis['ticks'] = [];
  const addTick = (at: number, label: string, isMajor: boolean) => {
    if (at >= since && at <= until) ticks.push({ at, label, isMajor });
  };
  const firstDay = dayOf(new Date(since), timeZone);
  const step = period === 'day' ? 1 : daysBetweenTicks[period];
  for (let count = 0; count <= diagnosticPeriods[period] + 1; count += step) {
    const midnight = startOfDay(addDays(firstDay, count), timeZone);
    addTick(midnight.getTime(), dayFormat.format(midnight), (count / step) % 2 === 1 || period === 'day');
    if (period !== 'day') continue;
    for (let hours = hoursBetweenTicks; hours < 24; hours += hoursBetweenTicks) {
      const moment = midnight.getTime() + hours * hour;
      addTick(moment, hourFormat.format(moment), hours % (2 * hoursBetweenTicks) === 0);
    }
  }
  return { since, until, ticks };
}
