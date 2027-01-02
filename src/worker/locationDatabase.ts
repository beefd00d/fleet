import { setTimeout as wait } from 'node:timers/promises';
import type { Database } from '../server/database/connection';
import { readDiskState } from '../server/disk';
import {
  downloadLocationDatabase,
  isLocationDatabaseUsable,
  locationDatabaseFileIn,
} from '../server/integrations/dbIpCityLite';
import { deleteGeoLite, geoLiteEditions, readGeoLiteState } from '../server/integrations/geoLite';
import { renewLocalNetworks } from '../server/locations/addressLookups';
import { isGeoLiteInUse, renewPlaces, saveDownloadProblem } from '../server/locations/fallbackDatabase';
import { describeError, writeLog } from '../server/log';
import type { WorkerSettings } from '../server/settings';

const pauseMilliseconds = 60 * 60_000;

let running: Promise<void> | undefined;

/** The monthly refresh can be due while the hourly look gets a missing file, and both would write the same one. */
const downloadOnce = (address: string, dataDirectory: string, signal: AbortSignal): Promise<void> =>
  (running ??= download(address, dataDirectory, signal).finally(() => {
    running = undefined;
  }));

async function download(address: string, dataDirectory: string, signal: AbortSignal) {
  if (readDiskState(dataDirectory) !== 'enough') throw new Error('The disk is nearly full');
  await downloadLocationDatabase({ address, databaseFile: locationDatabaseFileIn(dataDirectory), signal });
  writeLog('info', 'The location database was downloaded');
}

/**
 * Looks every hour whether Fleet has a database that it may use, as long as the worker runs. This is no scheduled task, because the owner could
 * turn that off, and the license of GeoLite2 still counts. Never throws.
 */
export async function keepLocationDatabases(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  while (!isAborted(signal)) {
    try {
      await checkLocationDatabases(database, settings, signal);
    } catch (error) {
      if (!isAborted(signal)) {
        writeLog('warning', 'The location databases could not be checked', { error: describeError(error) });
      }
    }
    await wait(pauseMilliseconds, undefined, { signal }).catch(() => undefined);
  }
}

/** Deletes GeoLite2 when it is too old or damaged, and gets DB-IP when that has to answer and is missing. */
export async function checkLocationDatabases(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  const { FLEET_DATA_DIRECTORY: directory, FLEET_LOCATION_DATABASE_ADDRESS: address } = settings;
  const unusable = geoLiteEditions.filter((edition) => readGeoLiteState(directory, edition).status === 'unusable');
  if (unusable.length > 0) {
    deleteGeoLite(directory, unusable);
    renewLocalNetworks(database, settings);
  }
  const isDbIpMissing = !isLocationDatabaseUsable(locationDatabaseFileIn(directory));
  if (address && isDbIpMissing && !isGeoLiteInUse(database, settings)) {
    try {
      await refreshDbIp(database, settings, address, signal);
    } catch (error) {
      signal.throwIfAborted();
      writeLog('warning', 'The location database could not be downloaded', { error: describeError(error) });
    }
  }
  renewPlaces(database, settings);
}

/** Downloads DB-IP, and remembers how that went for the page of the integrations. */
export async function refreshDbIp(
  database: Database,
  { FLEET_DATA_DIRECTORY: directory }: WorkerSettings,
  address: string,
  signal: AbortSignal,
) {
  try {
    await downloadOnce(address, directory, signal);
  } catch (error) {
    if (!isAborted(signal)) saveDownloadProblem(database, 'db-ip', 'DB-IP City Lite could not be downloaded');
    throw error;
  }
  saveDownloadProblem(database, 'db-ip', null);
}

const isAborted = (signal: AbortSignal) => signal.aborted;
