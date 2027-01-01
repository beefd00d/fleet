export interface Period {
  start: Date;
  end: Date;
}

const firstDay = 1;
const millisecondsPerDay = 86_400_000;

/** The day on which the provider starts to count again in this month, or the last one of a shorter month. `month` is from 0, and can be out of the year. */
function findReset(year: number, month: number, resetDay: number): Date {
  const firstOfNextMonth = Date.UTC(year, month + 1, firstDay);
  const day = Math.min(resetDay, new Date(firstOfNextMonth - millisecondsPerDay).getUTCDate());
  return new Date(Date.UTC(year, month, day));
}

/** The billing period that a moment is in. The calendar month while nobody knows the day of the reset. Days begin at midnight in UTC. */
export function findPeriod(moment: Date, resetDay: number | null): Period {
  const day = resetDay ?? firstDay;
  const [year, month] = [moment.getUTCFullYear(), moment.getUTCMonth()];
  const isAfterReset = findReset(year, month, day) <= moment;
  const startMonth = isAfterReset ? month : month - 1;
  return { start: findReset(year, startMonth, day), end: findReset(year, startMonth + 1, day) };
}
