import { and, asc, desc, eq, ne, or } from 'drizzle-orm';
import type { LocationChoice, LocationInput, SavedLocation } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { location, machine } from '../database/schema';
import { normalizePlaceName } from './placeNames';
import { locationColumns } from './searchLocations';

/** The places to offer first. The full list has over 100,000, so it is only ever searched. */
export const listLocations = (database: Database): LocationChoice[] =>
  database
    .select(locationColumns)
    .from(location)
    .where(or(eq(location.common, true), eq(location.inUse, true)))
    .orderBy(asc(location.city), asc(location.country))
    .all();

/** Where the last machine at home was added. The next one is most likely there too. */
export const findHomeLocation = (database: Database): LocationChoice | null =>
  database
    .select(locationColumns)
    .from(machine)
    .innerJoin(location, eq(machine.locationId, location.id))
    .where(eq(machine.hosting, 'home'))
    .orderBy(desc(machine.createdAt))
    .limit(1)
    .get() ?? null;

/** The other place that uses this code now. Codes repeat between countries, and only one place may use a code. */
export const findCodeUser = (database: Reader, { id, code }: { id: string; code: string }) =>
  database
    .select({ city: location.city, country: location.country })
    .from(location)
    .where(and(eq(location.code, code), eq(location.inUse, true), ne(location.id, id)))
    .get();

/** Adds a place, or changes the one with this id. */
export function saveLocation(database: Database, { id = '', ...values }: LocationInput): SavedLocation {
  return database.transaction(
    (transaction): SavedLocation => {
      const existing = transaction.select().from(location).where(eq(location.id, id)).get();
      if (id && !existing) {
        return refuse('This location no longer exists. Reload the page');
      }
      const isCodeNew = existing?.code !== values.code;
      if (existing?.inUse && isCodeNew) {
        return refuse(`The code of ${existing.city} cannot change, because identifiers contain it`);
      }
      const codeUser = isCodeNew && findCodeUser(transaction, { id, code: values.code });
      if (codeUser) {
        return refuse(
          `${codeUser.city} (${codeUser.country}) already uses the code ${values.code}. Choose a different one`,
        );
      }
      if (!existing) {
        const same = transaction
          .select({ city: location.city, code: location.code })
          .from(location)
          .where(and(eq(location.country, values.country), eq(location.code, values.code)))
          .all()
          .find(({ city }) => normalizePlaceName(city) === normalizePlaceName(values.city));
        if (same) return refuse(`${same.city} is already on the list with the code ${same.code}`);
      }
      const saved = existing
        ? transaction.update(location).set(values).where(eq(location.id, id)).returning(locationColumns).get()
        : transaction.insert(location).values(values).returning(locationColumns).get();
      return { ok: true, location: saved };
    },
    { behavior: 'immediate' },
  );
}

const refuse = (problem: string): SavedLocation => ({ ok: false, problem });
