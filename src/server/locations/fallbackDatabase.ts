import { and, asc, desc, eq } from 'drizzle-orm';
import { fallbackDatabaseSchema, type FallbackDatabase } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { addressLookup, machine, machineAddress } from '../database/schema';
import { locationDatabaseFileIn, lookUpAddress } from '../integrations/dbIpCityLite';
import { deleteGeoLite, findGeoLitePlace, readGeoLiteState } from '../integrations/geoLite';
import type { DetectedPlace } from '../integrations/ipDatabase';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import type { WorkerSettings } from '../settings';

const choiceKey = 'fallback_database';

type FileSettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY'>;

export interface FoundPlace {
  place: DetectedPlace;
  source: FallbackDatabase;
}

/** The database that the owner chose for what iplocate.io does not say. */
export const readFallbackDatabase = (database: Reader): FallbackDatabase =>
  readSavedSetting(database, choiceKey, fallbackDatabaseSchema) ?? 'db-ip';

export const saveFallbackDatabase = (database: Pick<Database, 'insert'>, chosen: FallbackDatabase) =>
  writeSavedSetting(database, choiceKey, chosen);

/** False also when the owner chose GeoLite2 and Fleet has no file of it that it may use. Then DB-IP answers. */
export const isGeoLiteInUse = (database: Reader, { FLEET_DATA_DIRECTORY: directory }: FileSettings): boolean =>
  readFallbackDatabase(database) === 'geolite2' && readGeoLiteState(directory, 'GeoLite2-City').status === 'usable';

/** Asks only files on this machine. Null for an address that is not in them. Throws when neither can be read. */
export function findPlaceLocally(
  database: Reader,
  { FLEET_DATA_DIRECTORY: directory }: FileSettings,
  address: string,
): FoundPlace | null {
  if (readFallbackDatabase(database) === 'geolite2') {
    try {
      const place = findGeoLitePlace(directory, address);
      return place && { place, source: 'geolite2' };
    } catch (error) {
      writeLog('warning', 'GeoLite2 cannot be used, so DB-IP is asked', { error: describeError(error) });
    }
  }
  return findDbIpPlace(locationDatabaseFileIn(directory), address);
}

export function findDbIpPlace(databaseFile: string, address: string): FoundPlace | null {
  const place = lookUpAddress(databaseFile, address);
  return place && { place, source: 'db-ip' };
}

export const describePlace = ({ city, region, country }: DetectedPlace) =>
  [city, region, country].filter(Boolean).join(', ');

/**
 * The licence of GeoLite2 also covers what was read from it. So what Fleet keeps of it is read again after each look for a new version, from DB-IP
 * when GeoLite2 is not used any more.
 */
export function renewGeoLitePlaces(database: Database, settings: FileSettings) {
  const machines = database
    .select({ id: machine.id })
    .from(machine)
    .where(eq(machine.detectedLocationSource, 'geolite2'))
    .all();
  for (const { id } of machines) {
    const found = findPlaceOfMachine(database, settings, id);
    database
      .update(machine)
      .set({ detectedLocation: found && describePlace(found.place), detectedLocationSource: found && found.source })
      .where(eq(machine.id, id))
      .run();
  }
}

function findPlaceOfMachine(database: Reader, settings: FileSettings, machineId: string): FoundPlace | null {
  const main = database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'public'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .orderBy(desc(machineAddress.isPrimary), asc(machineAddress.family), asc(machineAddress.firstSeenAt))
    .get();
  try {
    return main ? findPlaceLocally(database, settings, main.address) : null;
  } catch {
    return null;
  }
}

/** Deletes the files of GeoLite2 and what was read from them, as its licence asks. The owner has chosen DB-IP before. */
export function forgetGeoLite(database: Database, settings: FileSettings) {
  deleteGeoLite(settings.FLEET_DATA_DIRECTORY);
  database.delete(addressLookup).where(eq(addressLookup.source, 'geolite2')).run();
  renewGeoLitePlaces(database, settings);
}
