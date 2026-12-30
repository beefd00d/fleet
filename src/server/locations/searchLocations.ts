import { asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { LocationChoice } from '../../shared';
import type { Database } from '../database/connection';
import { location } from '../database/schema';
import { listSpellings, normalizePlaceName, otherNames } from './placeNames';

const mostResults = 30;

export const locationColumns = {
  id: location.id,
  unlocode: location.unlocode,
  country: location.country,
  code: location.code,
  city: location.city,
  region: location.region,
  common: location.common,
  inUse: location.inUse,
};

/** Finds places whose city starts with the text in some spelling, or whose code is the text. */
export function searchLocations(database: Database, text: string): LocationChoice[] {
  const plainText = normalizePlaceName(text);
  const withOtherName = Object.entries(otherNames)
    .filter(([, name]) => plainText !== '' && normalizePlaceName(name).startsWith(plainText))
    .map(([unlocode]) => unlocode);
  return database
    .select(locationColumns)
    .from(location)
    .where(
      or(
        ...listSpellings(text).map((spelling) => {
          const startsWithText = `${spelling.replaceAll(/[\\%_]/g, String.raw`\$&`)}%`;
          return sql`${location.city} like ${startsWithText} escape '\\'`;
        }),
        eq(location.code, text.toLowerCase()),
        inArray(location.unlocode, withOtherName),
      ),
    )
    .orderBy(desc(location.inUse), desc(location.common), asc(location.city), asc(location.country))
    .limit(mostResults)
    .all();
}
