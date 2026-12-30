import { z } from 'zod';

const longestKey = 200;
const keySchema = (start: string) =>
  z
    .string()
    .trim()
    .max(longestKey)
    .regex(new RegExp(`^${start}_[A-Za-z0-9_]+$`), `Starts with ${start}_ and has only letters, digits and _`);

/** Both parts of an API key of Porkbun, as its website shows them. */
export const porkbunKeysSchema = z.strictObject({ apiKey: keySchema('pk1'), secretKey: keySchema('sk1') });
export type PorkbunKeys = z.infer<typeof porkbunKeysSchema>;

/** What the last test found out while Porkbun could be reached. */
export const porkbunCheckSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** The address from which Porkbun sees Fleet. Null when it refused the keys. */
  seenFrom: z.string().nullable(),
  /** Sentences for the owner. Empty when Fleet can create the names of machines. */
  problems: z.array(z.string()),
});
export type PorkbunCheck = z.infer<typeof porkbunCheckSchema>;

/** `unreadable` are keys that Fleet's secret key does not open. The keys themselves never leave the server. */
export type SavedKeysState = 'missing' | 'unreadable' | 'set';
