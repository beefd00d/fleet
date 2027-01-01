import { and, eq, like, or } from 'drizzle-orm';
import { splitIdentifier } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { identifierHistory, location, machine, reservedLabel, role } from '../database/schema';
import { findCodeUser } from '../locations/locations';
import { markItemSkipped, reservedNamesItem } from '../setup/skippedItems';

type Role = typeof role.$inferSelect;
type Location = typeof location.$inferSelect;

export const findReservation = (database: Reader, name: string) =>
  database.select().from(reservedLabel).where(eq(reservedLabel.name, name)).get();

/** Why a new machine cannot get this name. */
export function findNameProblem(database: Reader, name: string): string | null {
  return (
    findNameInUse(database, name) ??
    (findReservation(database, name) ? `${name} is on your list of reserved names` : null)
  );
}

/** The same without the list of reserved names, for a machine that is on it because it already has this name. */
export function findNameInUse(database: Reader, name: string): string | null {
  const user = database.select({ lifecycle: machine.lifecycle }).from(machine).where(eq(machine.name, name)).get();
  if (!user) return null;
  return user.lifecycle === 'retired'
    ? `${name} was the name of a machine that is retired. Names are never used twice`
    : `${name} is already the name of a machine`;
}

/**
 * Takes the name off the list of reserved names, because the machine that has it is in Fleet now. An identifier that was
 * reserved with it and that the machine did not get was in use outside Fleet, so it stays blocked.
 */
export function releaseReservation(
  transaction: Transaction,
  { machineId, name, identifier }: { machineId: string; name: string; identifier: string | null },
) {
  const reservation = transaction.delete(reservedLabel).where(eq(reservedLabel.name, name)).returning().get();
  // The last of them is in Fleet now, so "Getting started" does not ask for names again.
  if (reservation && !transaction.select().from(reservedLabel).get()) markItemSkipped(transaction, reservedNamesItem);
  if (!reservation?.identifier || reservation.identifier === identifier) return;
  transaction
    .insert(identifierHistory)
    .values({ machineId, identifier: reservation.identifier, changedAt: new Date() })
    .onConflictDoNothing()
    .run();
}

/** Why a machine with this role and location cannot get this identifier. */
export function findIdentifierProblem(
  database: Reader,
  chosen: { identifier: string; name: string | null; role: Role; location: Location },
): string | null {
  const { identifier, name } = chosen;
  const parts = splitIdentifier(identifier);
  if (parts.roleCode !== chosen.role.code || parts.locationCode !== chosen.location.code || parts.sequence === 0) {
    return `${identifier} does not fit the role ${chosen.role.name} in ${chosen.location.city}`;
  }
  const isUsed =
    database.select({ id: machine.id }).from(machine).where(eq(machine.identifier, identifier)).get() ??
    database
      .select({ id: identifierHistory.id })
      .from(identifierHistory)
      .where(eq(identifierHistory.identifier, identifier))
      .get();
  const reservation = database
    .select({ name: reservedLabel.name })
    .from(reservedLabel)
    .where(eq(reservedLabel.identifier, identifier))
    .get();
  return isUsed || (reservation && reservation.name !== name)
    ? `${identifier} was used before or is reserved, and is never given out again`
    : findNumberProblem(database, { ...chosen, sequence: parts.sequence });
}

/**
 * A machine that kept its identifier with a new role or location kept its number too. So a number can be taken although
 * the identifier made from it is free.
 */
export function findNumberProblem(
  database: Reader,
  wanted: { role: Role; location: Location; sequence: number | null },
): string | null {
  if (wanted.sequence === null) return null;
  const other = database
    .select({ identifier: machine.identifier })
    .from(machine)
    .where(
      and(
        eq(machine.primaryRoleId, wanted.role.id),
        eq(machine.locationId, wanted.location.id),
        eq(machine.sequence, wanted.sequence),
      ),
    )
    .get();
  return other
    ? `${other.identifier ?? 'Another machine'} already has the number ${wanted.sequence} with this role and location. Take another number`
    : null;
}

/**
 * Lets another place use a code again, once no machine is there and no identifier was made with it. Looks at the place
 * that a machine left and at the one in the identifier it had, which differ when it kept its identifier after a move.
 */
export function releaseUnusedLocations(
  transaction: Transaction,
  { locationId, identifier }: { locationId: string | null; identifier: string | null },
) {
  const left = or(
    locationId === null ? undefined : eq(location.id, locationId),
    identifier === null ? undefined : eq(location.code, splitIdentifier(identifier).locationCode),
  );
  if (!left) return;
  for (const { id, code } of transaction
    .select()
    .from(location)
    .where(and(eq(location.inUse, true), left))
    .all()) {
    const withCode = `%.${code}`;
    const isUsed =
      transaction.select({ id: machine.id }).from(machine).where(eq(machine.locationId, id)).get() ??
      transaction.select({ id: machine.id }).from(machine).where(like(machine.identifier, withCode)).get() ??
      transaction
        .select({ id: identifierHistory.id })
        .from(identifierHistory)
        .where(like(identifierHistory.identifier, withCode))
        .get();
    if (!isUsed) transaction.update(location).set({ inUse: false }).where(eq(location.id, id)).run();
  }
}

/** Codes repeat between countries, so only one place at a time may use a code. */
export function findLocationProblem(database: Reader, { id, code, inUse, city }: Location): string | null {
  if (inUse) return null;
  const other = findCodeUser(database, { id, code });
  return other
    ? `${other.city} (${other.country}) already uses the code ${code}. Give ${city} another code, or choose another place`
    : null;
}
