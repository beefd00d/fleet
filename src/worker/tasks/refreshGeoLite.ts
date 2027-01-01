import type { Database } from '../../server/database/connection';
import { readDiskState } from '../../server/disk';
import {
  deleteGeoLite,
  downloadGeoLite,
  geoLiteEditions,
  MaxmindError,
  readGeoLiteState,
} from '../../server/integrations/geoLite';
import { readMaxmindKeys, saveDownloadOutcome } from '../../server/integrations/maxmindAccess';
import { renewLocalNetworks } from '../../server/locations/addressLookups';
import { forgetGeoLite, readFallbackDatabase, renewGeoLitePlaces } from '../../server/locations/fallbackDatabase';
import { describeError, writeLog } from '../../server/log';
import type { WorkerSettings } from '../../server/settings';
import { fetchMissingDbIp } from '../locationDatabase';
import type { FleetTask } from './task';

const notChosen = { skipped: 'The owner chose DB-IP City Lite' };

/**
 * Gets new versions of GeoLite2 while the owner has chosen it, and deletes what its licence does not allow any more. When that fails, DB-IP
 * answers as soon as the old files are too old.
 */
export const refreshGeoLite: FleetTask = async (database, settings, signal) => {
  if (readFallbackDatabase(database) !== 'geolite2') {
    forgetGeoLite(database, settings);
    return notChosen;
  }
  const problem = await download(database, settings, signal);
  // The owner can have chosen DB-IP, or removed the keys, while the download ran.
  if (readFallbackDatabase(database) !== 'geolite2') {
    forgetGeoLite(database, settings);
    return notChosen;
  }
  const { FLEET_DATA_DIRECTORY: directory } = settings;
  const unusable = geoLiteEditions.filter((edition) => readGeoLiteState(directory, edition).status === 'unusable');
  deleteGeoLite(directory, unusable);
  if (readGeoLiteState(directory, 'GeoLite2-City').status !== 'usable') await fetchMissingDbIp(settings, signal);
  renewGeoLitePlaces(database, settings);
  renewLocalNetworks(database, settings);
  if (problem !== null) throw new Error(problem);
  return undefined;
};

/** Null when Fleet has the newest versions, else why not. */
async function download(database: Database, settings: WorkerSettings, signal: AbortSignal): Promise<string | null> {
  const { FLEET_DATA_DIRECTORY: dataDirectory, FLEET_MAXMIND_ADDRESS: service } = settings;
  const saved = readMaxmindKeys(settings);
  if (saved.state !== 'set') return 'The licence key of MaxMind cannot be opened. Enter it again';
  let problem: string | null = null;
  try {
    if (readDiskState(dataDirectory) !== 'enough') throw new MaxmindError('The disk is nearly full');
    for (const edition of geoLiteEditions) {
      const outcome = await downloadGeoLite({ service, keys: saved.access, edition, dataDirectory, signal });
      if (outcome === 'downloaded') writeLog('info', `The database ${edition} was downloaded`);
    }
  } catch (error) {
    signal.throwIfAborted();
    problem = error instanceof MaxmindError ? error.message : 'The databases of MaxMind could not be saved';
    writeLog('warning', 'GeoLite2 could not be refreshed', { error: describeError(error) });
  }
  saveDownloadOutcome(database, settings, saved.access, problem);
  return problem;
}
