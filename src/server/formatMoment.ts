import { getWebSettings } from './settings';

/** Kept, because making one takes longer than everything else that a page does with a moment. */
const formats = new Map<string, Intl.DateTimeFormat>();

/**
 * Written on the server, because the timezone is a setting, and because Node and the browser put different spaces
 * into the same time, which React reports as a difference.
 */
export function formatMoment(moment: Date, timeStyle: 'short' | 'medium' = 'short'): string {
  const timeZone = getWebSettings().FLEET_TIMEZONE;
  const key = `${timeZone} ${timeStyle}`;
  const format = formats.get(key) ?? new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle, timeZone });
  formats.set(key, format);
  return format.format(moment);
}
