import { eq } from 'drizzle-orm';
import type { LocationChoice } from '../../shared';
import type { Database } from '../database/connection';
import { location } from '../database/schema';
import type { DetectedPlace } from '../integrations/dbIpCityLite';
import { normalizePlaceName } from './placeNames';
import { findRegionCode } from './regions';
import { locationColumns } from './searchLocations';

/** What the lookup calls a place that Fleet has under another name, by UN/LOCODE. */
const namesInLookup: Record<string, string> = {
  // `Frankfurt (Oder)` without what is in brackets. The region tells it from the other one.
  'DE FFO': 'Frankfurt',
  'DE FRA': 'Frankfurt am Main',
  'IN BLR': 'Bengaluru',
  'US WAS': 'Washington D.C.',
};

type Match = { location: LocationChoice; isAmbiguous: false } | { location: null; isAmbiguous: boolean };

/** Finds the place in Fleet for a detected city. When several fit equally well it chooses none of them. */
export function matchLocation(database: Database, place: DetectedPlace): Match {
  const candidates = database
    .select(locationColumns)
    .from(location)
    .where(eq(location.country, place.country))
    .all()
    .filter((candidate) => isSamePlace(candidate, place));
  for (const group of [
    candidates,
    candidates.filter(({ inUse }) => inUse),
    candidates.filter(({ common }) => common),
  ]) {
    const [only, another] = group;
    if (only && !another) return { location: only, isAmbiguous: false };
  }
  return { location: null, isAmbiguous: candidates.length > 1 };
}

/** Compares country, city and, where both sides have one that Fleet can compare, the region. */
export function isSamePlace(candidate: LocationChoice, { country, region, city }: DetectedPlace): boolean {
  if (candidate.country !== country || city === null) return false;
  const names = [candidate.city, namesInLookup[candidate.unlocode ?? ''] ?? candidate.city].map(normalizePlaceName);
  if (!names.includes(normalizePlaceName(city))) return false;
  const regionCode = region && findRegionCode(country, region);
  return (
    !regionCode ||
    candidate.region === null ||
    candidate.region === regionCode ||
    // A place that the owner added can have the name of the region.
    findRegionCode(country, candidate.region) === regionCode
  );
}
