import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { machineAddress } from '../database/schema';
import type { ReverseLookup } from '../integrations/reverseDns';

/** Never for other scopes: a resolver outside would learn about private networks, and knows no name for them. */
const isLookedUp = and(eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active'));

const selectedColumns = { id: machineAddress.id, address: machineAddress.address };
type AddressToLookUp = Pick<typeof machineAddress.$inferSelect, 'id' | 'address'>;

async function saveReverseNames(database: Database, addresses: AddressToLookUp[], lookUp: ReverseLookup) {
  await Promise.all(
    addresses.map(async ({ id, address }) => {
      const reverseNames = await lookUp(address);
      // Without an answer the last names stay, together with the moment that they are from.
      if (reverseNames === null) return;
      database
        .update(machineAddress)
        .set({ reverseNames, reverseLookedUpAt: new Date() })
        .where(eq(machineAddress.id, id))
        .run();
    }),
  );
}

/** Looks up the DNS name of each public address of every machine. */
export const refreshReverseNames = (database: Database, lookUp: ReverseLookup) =>
  saveReverseNames(database, database.select(selectedColumns).from(machineAddress).where(isLookedUp).all(), lookUp);

/**
 * Looks up addresses that were never looked up, so that a new one does not wait for the next daily run. `tried` has those
 * that this process asked for, because one that nobody answers would otherwise be asked for again every second.
 */
export async function lookUpNewAddresses(database: Database, tried: Set<string>, lookUp: ReverseLookup) {
  const added = database
    .select(selectedColumns)
    .from(machineAddress)
    .where(and(isLookedUp, isNull(machineAddress.reverseLookedUpAt)))
    .all()
    .filter(({ id }) => !tried.has(id));
  added.forEach(({ id }) => tried.add(id));
  await saveReverseNames(database, added, lookUp);
}
