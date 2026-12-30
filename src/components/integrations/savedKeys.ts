import type { z } from 'zod';
import type { SavedKeysState } from '../../shared';

export const stateTags: Record<SavedKeysState, { color: string; text: string }> = {
  missing: { color: 'default', text: 'Not set' },
  unreadable: { color: 'error', text: 'Cannot be opened' },
  set: { color: 'success', text: 'Set' },
};

/** Checks a field with the schema that the server uses, and shows its message. */
export const fieldRule = (schema: z.ZodType) => ({
  validator: (_rule: unknown, value: unknown) => {
    const result = schema.safeParse(value ?? '');
    return result.success ? Promise.resolve() : Promise.reject(new Error(result.error.issues[0]?.message));
  },
});
