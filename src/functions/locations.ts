import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { locationDatabaseFileIn } from '../server/integrations/dbIpCityLite';
import {
  findHomeLocation,
  listLocations as readLocations,
  saveLocation as storeLocation,
} from '../server/locations/locations';
import { suggestLocation } from '../server/locations/suggestLocation';
import { getWebSettings } from '../server/settings';
import {
  locationSchema,
  locationSuggestionSchema,
  noInputSchema,
  savedLocationSchema,
  saveLocationSchema,
  suggestLocationSchema,
} from '../shared';

/** Only a suggestion: the owner must confirm it. Shown together with a link to https://db-ip.com, as its licence asks. */
export const suggestLocationForAddress = createServerFn({ method: 'GET' })
  .validator(suggestLocationSchema)
  .handler(async ({ data }) => {
    const databaseFile = locationDatabaseFileIn(getWebSettings().FLEET_DATA_DIRECTORY);
    return locationSuggestionSchema.parse(await suggestLocation(getDatabase(), databaseFile, data));
  });

/** The places that are common or in use. */
export const listLocations = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => locationSchema.array().parse(readLocations(getDatabase())));

/** The place of the machine at home that was added last, or null. */
export const fetchHomeLocation = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => locationSchema.nullable().parse(findHomeLocation(getDatabase())));

export const saveLocation = createServerFn({ method: 'POST' })
  .validator(saveLocationSchema)
  .handler(({ data }) => savedLocationSchema.parse(storeLocation(getDatabase(), data)));
