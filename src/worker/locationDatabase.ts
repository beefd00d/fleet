import { setTimeout as wait } from 'node:timers/promises';
import type { Database } from '../server/database/connection';
import { readDiskState } from '../server/disk';
import {
  downloadLocationDatabase,
  isLocationDatabaseUsable,
  locationDatabaseFileIn,
} from '../server/integrations/dbIpCityLite';
import { isGeoLiteInUse } from '../server/locations/fallbackDatabase';
import { describeError, writeLog } from '../server/log';
import type { WorkerSettings } from '../server/settings';

const retryMilliseconds = 60 * 60_000;

let running: Promise<void> | undefined;

/** The monthly refresh can be due while the start of the worker gets a missing file, and both would write the same one. */
export const downloadOnce = (address: string, dataDirectory: string, signal: AbortSignal): Promise<void> =>
  (running ??= download(address, dataDirectory, signal).finally(() => {
    running = undefined;
  }));

async function download(address: string, dataDirectory: string, signal: AbortSignal) {
  if (readDiskState(dataDirectory) !== 'enough') throw new Error('The disk is nearly full');
  await downloadLocationDatabase({ address, databaseFile: locationDatabaseFileIn(dataDirectory), signal });
  writeLog('info', 'The location database was downloaded');
}

/**
 * Gets the location database when it is missing or damaged, and tries again every hour until it is there. Not while GeoLite2 answers in its place.
 * Never throws.
 */
export async function fetchMissingLocationDatabase(
  database: Database,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<void> {
  if (!settings.FLEET_LOCATION_DATABASE_ADDRESS) return;
  while (!isGeoLiteInUse(database, settings) && !(await fetchMissingDbIp(settings, signal))) {
    await wait(retryMilliseconds, undefined, { signal }).catch(() => undefined);
    if (isAborted(signal)) return;
  }
}

/** Tries it once. True when there is nothing more to do, also because the worker stops. */
export async function fetchMissingDbIp(
  { FLEET_LOCATION_DATABASE_ADDRESS: address, FLEET_DATA_DIRECTORY: dataDirectory }: WorkerSettings,
  signal: AbortSignal,
): Promise<boolean> {
  if (!address || isLocationDatabaseUsable(locationDatabaseFileIn(dataDirectory))) return true;
  try {
    await downloadOnce(address, dataDirectory, signal);
    return true;
  } catch (error) {
    if (isAborted(signal)) return true;
    writeLog('warning', 'The location database could not be downloaded', { error: describeError(error) });
    return false;
  }
}

const isAborted = (signal: AbortSignal) => signal.aborted;
