import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { getDatabase } from '../server/database';
import {
  listShortLocations,
  pickNames,
  previewNextIdentifier,
  storeLocation,
  suggestLocation,
} from '../server/locations/namingStandIn';
import { findNameProblem } from '../server/machines/labelRules';
import { addressSchema, idSchema, locationCodeSchema, machineNameSchema, noInputSchema } from '../shared';

// The only file through which the screens reach names, identifiers and locations. The functions here are a simple
// stand-in with the same names and answers as the real ones in `naming.ts` and `locations.ts`.

/** The ids of the roles, the main one first. */
const rolesSchema = z.array(idSchema).min(1);
const mostSuggestions = 20;
const longestPlaceName = 80;

/** `detected` is the text to show beside the field, also when no location in Fleet fits it. */
export const suggestLocationForAddress = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ address: addressSchema }))
  .handler(({ data }) => suggestLocation(getDatabase(), data.address));

/** Places that are common or in use. `findLocations` searches all of them. */
export const listLocations = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listShortLocations(getDatabase()));

/** Adds a place, or changes the one with this id. */
export const saveLocation = createServerFn({ method: 'POST' })
  .validator(
    z.strictObject({
      id: idSchema.optional(),
      country: z.string().regex(/^[A-Z]{2}$/, 'Use the two capital letters of the country, such as US'),
      code: locationCodeSchema,
      city: z.string().trim().min(1).max(longestPlaceName),
      region: z.string().trim().max(longestPlaceName).nullable(),
    }),
  )
  .handler(({ data }) => storeLocation(getDatabase(), data));

export const suggestNames = createServerFn({ method: 'GET' })
  .validator(
    z.strictObject({ roles: rolesSchema, locationId: idSchema, count: z.number().int().min(1).max(mostSuggestions) }),
  )
  .handler(({ data }) => pickNames(getDatabase(), data.count));

/** The identifier a machine would get now, or null when the role or location does not exist. */
export const previewIdentifier = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ roles: rolesSchema, locationId: idSchema, name: machineNameSchema }))
  .handler(({ data }) => previewNextIdentifier(getDatabase(), data.roles[0] ?? '', data.locationId));

/** `problem` says why the name cannot be used, or is null. */
export const checkName = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ name: machineNameSchema }))
  .handler(({ data }) => ({ problem: findNameProblem(getDatabase(), data.name) }));
