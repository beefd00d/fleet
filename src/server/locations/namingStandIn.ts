import { and, eq, ne, or } from 'drizzle-orm';
import { splitIdentifier, type ChangeResult } from '../../shared';
import type { Database } from '../database/connection';
import { identifierHistory, location, machine, reservedLabel, role } from '../database/schema';
import { describeAddress } from '../machines/addressScope';
import { findNameProblem } from '../machines/labelRules';
import { locationColumns, type LocationChoice } from './searchLocations';

// Example words and places only. The word list, the lookup of addresses and the rules for names are built elsewhere.
const words = ['atlas', 'copper', 'falcon', 'marble', 'orbit', 'pepper', 'salmon', 'tango', 'velvet', 'zebra'];
const placesOfExampleNetworks: [prefix: string, unlocode: string, detected: string][] = [
  ['192.0.2.', 'US NYC', 'New York, New York, US'],
  ['198.51.100.', 'DE FRA', 'Frankfurt am Main, Hesse, DE'],
];

export function suggestLocation(
  database: Database,
  text: string,
): { detected: string | null; location: LocationChoice | null } {
  const { address } = describeAddress(text);
  const [, unlocode, detected] = placesOfExampleNetworks.find(([prefix]) => address.startsWith(prefix)) ?? [];
  if (!unlocode || !detected) return { detected: null, location: null };
  const found = database.select(locationColumns).from(location).where(eq(location.unlocode, unlocode)).get();
  return { detected, location: found ?? null };
}

export const listShortLocations = (database: Database): LocationChoice[] =>
  database
    .select(locationColumns)
    .from(location)
    .where(or(eq(location.common, true), eq(location.inUse, true)))
    .orderBy(location.city)
    .all();

export interface LocationInput {
  id?: string | undefined;
  country: string;
  code: string;
  city: string;
  region: string | null;
}

export function storeLocation(
  database: Database,
  { id, ...values }: LocationInput,
): ChangeResult<{ location: LocationChoice }> {
  const user = database
    .select({ city: location.city })
    .from(location)
    .where(and(eq(location.code, values.code), eq(location.inUse, true), ne(location.id, id ?? '')))
    .get();
  if (user) return { ok: false, problem: `${user.city} already uses the code ${values.code}` };
  const stored = id
    ? database.update(location).set(values).where(eq(location.id, id)).returning(locationColumns).get()
    : database.insert(location).values(values).returning(locationColumns).get();
  return { ok: true, location: stored };
}

export const pickNames = (database: Database, count: number): string[] =>
  words
    .filter((word) => findNameProblem(database, word) === null)
    .sort(() => Math.random() - 0.5)
    .slice(0, count);

export function previewNextIdentifier(database: Database, mainRoleId: string, locationId: string): string | null {
  const chosenRole = database.select().from(role).where(eq(role.id, mainRoleId)).get();
  const chosenLocation = database.select().from(location).where(eq(location.id, locationId)).get();
  if (!chosenRole || !chosenLocation) return null;
  const used = [
    ...database.select({ identifier: machine.identifier }).from(machine).all(),
    ...database.select({ identifier: identifierHistory.identifier }).from(identifierHistory).all(),
    ...database.select({ identifier: reservedLabel.identifier }).from(reservedLabel).all(),
  ].flatMap(({ identifier }) => (identifier ? [splitIdentifier(identifier)] : []));
  const numbers = used
    .filter(({ roleCode, locationCode }) => roleCode === chosenRole.code && locationCode === chosenLocation.code)
    .map(({ sequence }) => sequence);
  // Also of machines that kept an identifier with another role or location in it.
  const numbersThere = database
    .select({ sequence: machine.sequence })
    .from(machine)
    .where(and(eq(machine.primaryRoleId, mainRoleId), eq(machine.locationId, locationId)))
    .all()
    .map(({ sequence }) => sequence ?? 0);
  const next = Math.max(0, ...numbers, ...numbersThere) + 1;
  return `${chosenRole.code}${String(next).padStart(2, '0')}.${chosenLocation.code}`;
}
