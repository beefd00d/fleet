import { setTimeout as wait } from 'node:timers/promises';
import { readDiskState } from '../server/disk';
import {
  downloadLocationDatabase,
  isLocationDatabaseUsable,
  locationDatabaseFileIn,
} from '../server/integrations/dbIpCityLite';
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

/** Gets the location database when it is missing or damaged, and tries again every hour until it is there. Never throws. */
export async function fetchMissingLocationDatabase(settings: WorkerSettings, signal: AbortSignal): Promise<void> {
  const { FLEET_LOCATION_DATABASE_ADDRESS: address, FLEET_DATA_DIRECTORY: dataDirectory } = settings;
  if (!address) return;
  const databaseFile = locationDatabaseFileIn(dataDirectory);
  while (!isLocationDatabaseUsable(databaseFile)) {
    try {
      await downloadOnce(address, dataDirectory, signal);
    } catch (error) {
      // Also how it ends when the worker stops.
      if (isAborted(signal)) return;
      writeLog('warning', 'The location database could not be downloaded', { error: describeError(error) });
      await wait(retryMilliseconds, undefined, { signal }).catch(() => undefined);
      if (isAborted(signal)) return;
    }
  }
}

const isAborted = (signal: AbortSignal) => signal.aborted;
