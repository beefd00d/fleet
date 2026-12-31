const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

/** A plain date is the same day in every timezone. */
export const formatDay = (date: string) => format.format(new Date(date));
