import { and, eq, ne } from 'drizzle-orm';
import { splitIdentifier } from '../../shared';
import type { Reader } from '../database/connection';
import { identifierHistory, location, machine, reservedLabel, role } from '../database/schema';

type Role = typeof role.$inferSelect;
type Location = typeof location.$inferSelect;

/** Why a new machine cannot get this name. */
export function findNameProblem(database: Reader, name: string): string | null {
  const isReserved = database
    .select({ id: reservedLabel.id })
    .from(reservedLabel)
    .where(eq(reservedLabel.name, name))
    .get();
  return findNameInUse(database, name) ?? (isReserved ? `${name} is on your list of reserved names` : null);
}

/** The same without the list of reserved names, for a machine that is on it because it already has this name. */
export function findNameInUse(database: Reader, name: string): string | null {
  const user = database.select({ lifecycle: machine.lifecycle }).from(machine).where(eq(machine.name, name)).get();
  if (!user) return null;
  return user.lifecycle === 'retired'
    ? `${name} was the name of a machine that is retired. Names are never used twice`
    : `${name} is already the name of a machine`;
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
    : null;
}

/** Codes repeat between countries, so only one place at a time may use a code. */
export function findLocationProblem(database: Reader, { id, code, inUse, city }: Location): string | null {
  if (inUse) return null;
  const other = database
    .select({ city: location.city, country: location.country })
    .from(location)
    .where(and(eq(location.code, code), eq(location.inUse, true), ne(location.id, id)))
    .get();
  return other
    ? `${other.city} (${other.country}) already uses the code ${code}. Give ${city} another code, or choose another place`
    : null;
}
