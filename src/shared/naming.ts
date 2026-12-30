import { z } from 'zod';
import { idSchema, machineIdentifierSchema, machineNameSchema } from './formats';

/** The ids of the roles, the main one first. Only the main one is part of the identifier. */
const rolesSchema = z.array(idSchema).min(1);
const mostSuggestions = 20;
// Longer than any valid name, so that a name that is too long gets an explanation instead of an error.
const longestTypedName = 200;
const typedNameSchema = z.string().max(longestTypedName);

export const suggestNamesSchema = z.strictObject({
  roles: rolesSchema,
  locationId: idSchema,
  count: z.number().int().min(1).max(mostSuggestions),
});
export type NameRequest = z.infer<typeof suggestNamesSchema>;

export const suggestedNamesSchema = z.array(machineNameSchema);

export const previewIdentifierSchema = z.strictObject({
  roles: rolesSchema,
  locationId: idSchema,
  name: typedNameSchema,
});
export type IdentifierRequest = z.infer<typeof previewIdentifierSchema>;

/** The identifier that the machine would get, or the reason why it gets none. */
export const identifierPreviewSchema = z.union([
  z.object({ identifier: machineIdentifierSchema, problem: z.null() }),
  z.object({ identifier: z.null(), problem: z.string() }),
]);
export type IdentifierPreview = z.infer<typeof identifierPreviewSchema>;

export const checkNameSchema = z.strictObject({ name: typedNameSchema });

/** Whether a new machine can get the name. `problem` is a sentence for the owner. */
export const nameCheckSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), problem: z.null() }),
  z.object({ status: z.enum(['invalid', 'taken', 'reserved']), problem: z.string() }),
]);
export type NameCheck = z.infer<typeof nameCheckSchema>;
