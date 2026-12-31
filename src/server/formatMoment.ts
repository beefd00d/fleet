import { getWebSettings } from './settings';

/**
 * Written on the server, because the timezone is a setting, and because Node and the browser put different spaces
 * into the same time, which React reports as a difference.
 */
export const formatMoment = (moment: Date, timeStyle: 'short' | 'medium' = 'short'): string =>
  new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle,
    timeZone: getWebSettings().FLEET_TIMEZONE,
  }).format(moment);
