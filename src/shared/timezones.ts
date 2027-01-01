import { z } from 'zod';

const utc = 'UTC';

/**
 * Node and Chrome still list these under their old names. A new Debian or Ubuntu knows the old ones only with the package `tzdata-legacy`, and
 * the roles of `bootstrap/` then stop.
 */
const currentNames: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

const toCurrentName = (timezone: string): string => currentNames[timezone] ?? timezone;

/** The name that Fleet uses for a timezone, or null when there is none. `Intl` does not care about capitals, and the files of the timezones on a machine do. */
export function findTimezone(name: string): string | null {
  // `Intl` also takes an offset such as +05:00, which systemd on the machines does not.
  if (!/^[a-z]/i.test(name)) return null;
  try {
    return toCurrentName(new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone);
  } catch {
    return null;
  }
}

/** From east to west. */
const unitedStates = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Phoenix',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
];

/** In the order of the list: the United States, UTC, and all others by name. `present` are names that it must have too. */
export function listTimezones(present: string[] = []): { unitedStates: string[]; utc: string; others: string[] } {
  const names = new Set([...Intl.supportedValuesOf('timeZone').map(toCurrentName), ...present]);
  const others = [...names].filter((name) => name !== utc && !unitedStates.includes(name)).toSorted();
  return { unitedStates, utc, others };
}

/** With the offset that the timezone has at this moment, such as "America/Chicago (UTC−06:00)". */
export function describeTimezone(name: string, moment = new Date()): string {
  if (name === utc) return utc;
  // Some browsers leave out the offset of a timezone that is the same as UTC.
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'longOffset' })
    .formatToParts(moment)
    .find(({ type }) => type === 'timeZoneName')
    ?.value.replace('GMT', '')
    .replace('-', '−');
  return `${name} (UTC${offset || '+00:00'})`;
}

const timezoneProblem = 'Must be a timezone, such as America/Chicago';

export const timezoneSchema = z.string().refine((name) => findTimezone(name) === name, { message: timezoneProblem });

/** Another way to write a timezone that exists, such as US/Central, becomes the usual one. For what was not chosen from the list. */
export const correctedTimezoneSchema = z.string().transform((name, context) => {
  const timezone = findTimezone(name);
  if (timezone !== null) return timezone;
  context.addIssue({ code: 'custom', message: timezoneProblem });
  return z.NEVER;
});
