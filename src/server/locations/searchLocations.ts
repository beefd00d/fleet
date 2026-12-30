import { asc, desc, or, sql } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { location } from '../database/schema';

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

/** Finds places whose city starts with the text, or whose code is the text. */
export function searchLocations(database: Database, text: string) {
  const startsWithText = `${text.replaceAll(/[\\%_]/g, String.raw`\$&`)}%`;
  return database
    .select(locationColumns)
    .from(location)
    .where(
      or(
        sql`${location.city} like ${startsWithText} escape '\\'`,
        sql`${location.code} = ${text.toLowerCase()}`,
      ),
    )
    .orderBy(desc(location.inUse), desc(location.common), asc(location.city), asc(location.country))
    .limit(mostResults)
    .all();
}

export type LocationChoice = ReturnType<typeof searchLocations>[number];
