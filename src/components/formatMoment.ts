/** In UTC, because the server and the browser must write the same text, and only the browser knows its timezone. */
export const formatMoment = (moment: string | null): string =>
  moment ? `${moment.slice(0, 10)} ${moment.slice(11, 16)} UTC` : 'Never';
