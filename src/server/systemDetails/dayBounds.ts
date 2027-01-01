const millisecondsPerDay = 86_400_000;

/** How far the clocks of a timezone are ahead of UTC at a moment. */
function offsetAt(moment: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(moment));
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  const local = Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'));
  return local - Math.floor(moment / 1000) * 1000;
}

export const offsetMinutesAt = (moment: Date, timeZone: string): number =>
  offsetAt(moment.getTime(), timeZone) / 60_000;

/** The first moment of a day such as `2026-12-31` in a timezone. */
export function startOfDay(day: string, timeZone: string): Date {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  // The clocks can change on this day or beside it, in some places at midnight itself. Then the day begins at one o'clock.
  const possible = [midnight - millisecondsPerDay, midnight + millisecondsPerDay]
    .map((moment) => new Date(midnight - offsetAt(moment, timeZone)))
    .toSorted((first, second) => first.getTime() - second.getTime());
  return possible.find((moment) => dayOf(moment, timeZone) === day) ?? new Date(midnight);
}

export const endOfDay = (day: string, timeZone: string): Date => startOfDay(addDays(day, 1), timeZone);

export const addDays = (day: string, count: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + count * millisecondsPerDay).toISOString().slice(0, 10);

export const dayOf = (moment: Date, timeZone: string): string =>
  new Date(moment.getTime() + offsetAt(moment.getTime(), timeZone)).toISOString().slice(0, 10);
