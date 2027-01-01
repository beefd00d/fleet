import { and, asc, desc, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { fallbackDatabaseSchema, lookupCheckSchema, type FallbackDatabase, type LookupCheck } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { addressLookup, machine, machineAddress, setting } from '../database/schema';
import { locationDatabaseFileIn, lookUpAddress } from '../integrations/dbIpCityLite';
import { deleteGeoLite, findGeoLitePlace, readGeoLiteState } from '../integrations/geoLite';
import type { DetectedPlace } from '../integrations/ipDatabase';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import type { WorkerSettings } from '../settings';

const choiceKey = 'fallback_database';
const downloadKeys: Record<FallbackDatabase, string> = { 'db-ip': 'db_ip_download', geolite2: 'geolite_download' };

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

/** The last download of each database. Null when it went well, or when there was none. */
export const readDownloadProblem = (database: Reader, source: FallbackDatabase): string | null =>
  readSavedSetting(database, downloadKeys[source], lookupCheckSchema)?.problems[0] ?? null;

export function saveDownloadProblem(database: Database, source: FallbackDatabase, problem: string | null) {
  if (problem === null) database.delete(setting).where(eq(setting.key, downloadKeys[source])).run();
  else {
    const check: LookupCheck = { checkedAt: new Date().toISOString(), problems: [problem] };
    writeSavedSetting(database, downloadKeys[source], check);
  }
}

/**
 * Looks up again what Fleet keeps of GeoLite2, because its licence also covers that, and every place that was forgotten. A machine keeps its
 * source without a place while no database can be read, which marks it for the next time.
 */
export function renewPlaces(database: Database, settings: FileSettings) {
  const machines = database
    .select({ id: machine.id, source: machine.detectedLocationSource })
    .from(machine)
    .where(
      or(
        eq(machine.detectedLocationSource, 'geolite2'),
        and(isNull(machine.detectedLocation), isNotNull(machine.detectedLocationSource)),
      ),
    )
    .all();
  for (const { id, source } of machines) {
    let detectedLocationSource = source;
    let detectedLocation: string | null = null;
    try {
      const found = findPlaceOfMachine(database, settings, id);
      detectedLocation = found && describePlace(found.place);
      detectedLocationSource = found && found.source;
    } catch (error) {
      writeLog('warning', 'The location database cannot be used', { error: describeError(error) });
    }
    database.update(machine).set({ detectedLocation, detectedLocationSource }).where(eq(machine.id, id)).run();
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
  return main ? findPlaceLocally(database, settings, main.address) : null;
}

/** Deletes the files of GeoLite2 and what was read from them, as its licence asks. The owner has chosen DB-IP before. */
export function forgetGeoLite(database: Database, settings: FileSettings) {
  deleteGeoLite(settings.FLEET_DATA_DIRECTORY);
  saveDownloadProblem(database, 'geolite2', null);
  database.delete(addressLookup).where(eq(addressLookup.source, 'geolite2')).run();
  renewPlaces(database, settings);
}
