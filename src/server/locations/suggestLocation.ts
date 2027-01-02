import { eq } from 'drizzle-orm';
import type { LocationChoice, LocationQuestion, LocationSuggestion } from '../../shared';
import type { Database } from '../database/connection';
import { location } from '../database/schema';
import type { DetectedPlace } from '../integrations/ipDatabase';
import type { AddressFacts } from '../integrations/iplocate';
import type { IplocateSettings } from '../integrations/iplocateAccess';
import { describeError, writeLog } from '../log';
import { findAddressFacts } from './addressLookups';
import { describePlace, findPlaceLocally, type FoundPlace } from './fallbackDatabase';
import { listLocations } from './locations';
import { isSamePlace, matchLocation } from './matchLocation';
import { normalizePlaceName } from './placeNames';
import { locationColumns } from './searchLocations';

const nothingFound = { detected: null, source: null, location: null, disagreement: null };

/** Asks iplocate.io when there is a key, and the database that the owner chose when there is none or the service does not know the city. */
export async function lookUpLocation(
  database: Database,
  settings: IplocateSettings,
  question: LocationQuestion,
): Promise<LocationSuggestion> {
  const facts = await findAddressFacts(database, settings, question.address, { savedOnly: question.savedOnly });
  return suggestLocation(database, (address) => findPlaceLocally(database, settings, address), question, facts);
}

/** Suggests where a machine is from its address. The owner decides, and a wrong or missing answer stops nothing. */
export function suggestLocation(
  database: Database,
  findLocally: (address: string) => FoundPlace | null,
  { address, productName, chosenLocationId }: LocationQuestion,
  facts: AddressFacts | null = null,
): LocationSuggestion {
  const hostingProvider = facts?.hostingProvider ?? null;
  let found: (Pick<LocationSuggestion, 'source'> & { place: DetectedPlace }) | null;
  try {
    found =
      facts?.country && facts.city
        ? { place: { country: facts.country, region: facts.region, city: facts.city }, source: 'iplocate' }
        : findLocally(address);
  } catch (error) {
    writeLog('warning', 'The location database cannot be used', { error: describeError(error) });
    return {
      ...nothingFound,
      hostingProvider,
      note: 'The lookup is not working at the moment. Choose the location yourself',
    };
  }
  if (!found) {
    return {
      ...nothingFound,
      hostingProvider,
      note: 'The lookup does not recognize this address. Choose the location yourself',
    };
  }

  const { place, source } = found;
  const { location: match, isAmbiguous } = matchLocation(database, place);
  const detected = describePlace(place);
  const chosen = chosenLocationId
    ? database.select(locationColumns).from(location).where(eq(location.id, chosenLocationId)).get()
    : undefined;
  return {
    detected,
    source,
    hostingProvider,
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
