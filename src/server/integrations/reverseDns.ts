import { NODATA, NOTFOUND } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { z } from 'zod';

const lookupTimeoutMilliseconds = 3000;
const mostNames = 5;
const longestName = 253;

// Whoever runs the address writes the answer, so it is examined like any other from outside.
const answerSchema = z
  .array(z.string().min(1).max(longestName))
  .transform((names) => [...new Set(names)].sort().slice(0, mostNames));

/** The names of an address, none when it has no name, or null when nobody answered. Never throws. */
export type ReverseLookup = (address: string) => Promise<string[] | null>;

/** Asks the resolver of the system. Only the address leaves the machine. */
export const lookUpReverseNames: ReverseLookup = async (address) => {
  try {
    const resolver = new Resolver({ timeout: lookupTimeoutMilliseconds, tries: 1 });
    return answerSchema.parse(await resolver.reverse(address));
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code === NOTFOUND || code === NODATA ? [] : null;
  }
};
