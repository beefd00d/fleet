import { z } from 'zod';
import { idSchema, locationCodeSchema } from './formats';
import { addressSchema } from './machines';
import { lookupSourceSchema } from './values';

const longestPlaceName = 80;
const longestProductName = 200;

export const countryCodeSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, 'Use the two-letter country code in capitals, such as US');

const cityNameSchema = z.string().trim().min(1, 'Enter the city').max(longestPlaceName);
const regionSchema = z
  .string()
  .trim()
  .max(longestPlaceName)
  .nullable()
  .transform((region) => region || null);

export const locationSchema = z.object({
  id: idSchema,
  /** Null for a place that the owner added. */
  unlocode: z.string().nullable(),
  country: z.string(),
  code: locationCodeSchema,
  city: z.string(),
  region: z.string().nullable(),
  common: z.boolean(),
  inUse: z.boolean(),
});
export type LocationChoice = z.infer<typeof locationSchema>;

/** Without an id it adds a place. `common` keeps its value when it is left out. */
export const saveLocationSchema = z.strictObject({
  id: idSchema.optional(),
  country: countryCodeSchema,
  code: locationCodeSchema,
  city: cityNameSchema,
  region: regionSchema,
  common: z.boolean().optional(),
});
export type LocationInput = z.infer<typeof saveLocationSchema>;

export const savedLocationSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), location: locationSchema }),
  z.object({ ok: z.literal(false), problem: z.string() }),
]);
export type SavedLocation = z.infer<typeof savedLocationSchema>;

/** With a product name or a chosen place, the answer also says when the lookup disagrees with it. */
export const suggestLocationSchema = z.strictObject({
  address: addressSchema,
  productName: z.string().max(longestProductName).optional(),
  chosenLocationId: idSchema.optional(),
  /** For a page that is only opened: sends the address to nobody, and uses what iplocate.io said before. */
  savedOnly: z.boolean().optional(),
});
export type LocationQuestion = z.infer<typeof suggestLocationSchema>;

export const locationSuggestionSchema = z.object({
  /** What the lookup found, such as `Dallas, Texas, US`. Shown also when Fleet has no such place. */
  detected: z.string().nullable(),
  /** Who said so. Its terms can ask for a link. Null when nothing was found. */
  source: lookupSourceSchema.nullable(),
  /** The company that the address belongs to, when iplocate.io knows it. The owner must confirm it. */
  hostingProvider: z.string().nullable(),
  /** The place in Fleet that fits. The owner must confirm it. */
  location: locationSchema.nullable(),
  /** Why there is no suggestion. A sentence for the owner. */
  note: z.string().nullable(),
  /** How it differs from the chosen place or the product name. A sentence for the owner, whose choice stays. */
  disagreement: z.string().nullable(),
});
export type LocationSuggestion = z.infer<typeof locationSuggestionSchema>;
