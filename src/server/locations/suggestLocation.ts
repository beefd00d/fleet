import { eq } from 'drizzle-orm';
import type { LocationChoice, LocationQuestion, LocationSuggestion } from '../../shared';
import type { Database } from '../database/connection';
import { location } from '../database/schema';
import { lookUpAddress, type DetectedPlace } from '../integrations/dbIpCityLite';
import { describeError, writeLog } from '../log';
import { listLocations } from './locations';
import { isSamePlace, matchLocation } from './matchLocation';
import { normalizePlaceName } from './placeNames';
import { locationColumns } from './searchLocations';

const nothingFound = { detected: null, location: null, disagreement: null };

/** Suggests where a machine is from its address. The owner decides, and a wrong or missing answer stops nothing. */
export async function suggestLocation(
  database: Database,
  databaseFile: string,
  { address, productName, chosenLocationId }: LocationQuestion,
): Promise<LocationSuggestion> {
  let place: DetectedPlace | null;
  try {
    place = await lookUpAddress(databaseFile, address);
  } catch (error) {
    writeLog('warning', 'The location database cannot be used', { error: describeError(error) });
    return { ...nothingFound, note: 'The lookup does not work at the moment. Choose the location yourself' };
  }
  if (!place) {
    return { ...nothingFound, note: 'The lookup does not know this address. Choose the location yourself' };
  }

  const { location: match, isAmbiguous } = matchLocation(database, place);
  const { country, region, city } = place;
  const detected = [city, region, country].filter(Boolean).join(', ');
  const chosen = chosenLocationId
    ? database.select(locationColumns).from(location).where(eq(location.id, chosenLocationId)).get()
    : undefined;
  return {
    detected,
    location: match,
    note: match ? null : describeMissingMatch(place, detected, isAmbiguous),
    disagreement: describeDisagreement(place, detected, chosen, findNamedPlaces(database, productName)),
  };
}

/** The well-known cities in the name of a product, such as `VPS Dallas 4 GB`. */
function findNamedPlaces(database: Database, productName = ''): LocationChoice[] {
  const text = ` ${normalizePlaceName(productName)} `;
  return listLocations(database).filter(({ city }) => {
    const name = normalizePlaceName(city);
    // A city without Latin letters has no name to compare.
    return name !== '' && text.includes(` ${name} `);
  });
}

function describeDisagreement(
  place: DetectedPlace,
  detected: string,
  chosen: LocationChoice | undefined,
  named: LocationChoice[],
): string | null {
  const isElsewhere = (other: LocationChoice) =>
    place.city === null ? other.country !== place.country : !isSamePlace(other, place);
  if (chosen) {
    return isElsewhere(chosen) ? `The lookup says ${detected}, and you chose ${chosen.city} (${chosen.country})` : null;
  }
  const [first] = named;
  return first && named.every(isElsewhere)
    ? `The lookup says ${detected}, and the product name says ${first.city}. Check it with the provider`
    : null;
}

function describeMissingMatch({ city }: DetectedPlace, detected: string, isAmbiguous: boolean): string {
  if (city === null) return `The lookup only knows the country, ${detected}. Choose the city yourself`;
  return isAmbiguous
    ? `Several places are called ${city}. Choose the right one yourself`
    : `${detected} is not on the list of locations. Choose the nearest one, or add it`;
}
