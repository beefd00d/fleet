import { z } from 'zod';

/** What is known about an item without asking an outside service. */
export type GettingStartedState = 'done' | 'missing' | 'untested' | 'failing' | 'withheld';

const longestKey = 100;
/** Any text, because the list is on the server, which refuses a key that it does not have. */
export const gettingStartedItemSchema = z.strictObject({ key: z.string().min(1).max(longestKey) });
