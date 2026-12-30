import type { z } from 'zod';

/** Checks a field with the same schema that the server uses. The own messages of Zod are not for the owner. */
export const schemaRule = (schema: z.ZodType, missing: string, wrong = missing) => ({
  validator: (_rule: unknown, value: unknown) => {
    if (value === undefined || value === null || value === '') return Promise.reject(new Error(missing));
    return schema.safeParse(value).success ? Promise.resolve() : Promise.reject(new Error(wrong));
  },
});
