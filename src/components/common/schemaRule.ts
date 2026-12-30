import type { z } from 'zod';

/** Checks a field with the same schema that the server uses. `missing` is the message for an empty field. */
export const schemaRule = (schema: z.ZodType, missing: string) => ({
  validator: (_rule: unknown, value: unknown) => {
    if (value === undefined || value === null || value === '') return Promise.reject(new Error(missing));
    const { success, error } = schema.safeParse(value);
    return success ? Promise.resolve() : Promise.reject(new Error(error.issues[0]?.message));
  },
});
