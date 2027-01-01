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
  'Etc/UTC': utc,
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

export const toCurrentTimezone = (timezone: string): string => currentNames[timezone] ?? timezone;

export const listTimezones = (): string[] =>
  [...new Set([utc, ...Intl.supportedValuesOf('timeZone').map(toCurrentTimezone)])].toSorted();

export const timezoneSchema = z.string().refine(
  (timezone) => {
    // `Intl` also takes an offset such as +05:00, which systemd on the machines does not.
    if (!/^[A-Z]/.test(timezone)) return false;
    try {
      return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: timezone }));
    } catch {
      return false;
    }
  },
  { message: 'Must be a timezone, such as America/Chicago' },
);
