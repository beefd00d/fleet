export interface Period {
  start: Date;
  end: Date;
}

const firstDay = 1;

/** The day on which the provider starts to count again in this month, or the last one of a shorter month. */
function findReset(year: number, month: number, resetDay: number): Date {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(resetDay, daysInMonth));
}

/**
 * The billing period that a moment is in. The calendar month while nobody knows the day of the reset. Days begin in the timezone of
 * the process (`TZ`), as for the schedules.
 */
export function findPeriod(moment: Date, resetDay: number | null): Period {
  const day = resetDay ?? firstDay;
  const year = moment.getFullYear();
  const month = moment.getMonth();
  const isAfterReset = findReset(year, month, day) <= moment;
  const startMonth = isAfterReset ? month : month - 1;
  return { start: findReset(year, startMonth, day), end: findReset(year, startMonth + 1, day) };
}
