import type { Database } from '../../server/database/connection';
import { readDiskState } from '../../server/disk';
import { downloadGeoLite, geoLiteEditions, MaxmindError, RefusedKeysError } from '../../server/integrations/geoLite';
import { readMaxmindKeys, saveRefusedKeys } from '../../server/integrations/maxmindAccess';
import { renewLocalNetworks } from '../../server/locations/addressLookups';
import { forgetGeoLite, readFallbackDatabase, saveDownloadProblem } from '../../server/locations/fallbackDatabase';
import { describeError, writeLog } from '../../server/log';
import type { WorkerSettings } from '../../server/settings';
import { checkLocationDatabases } from '../locationDatabase';
import type { FleetTask } from './task';

const notChosen = { skipped: 'The owner chose DB-IP City Lite' };

/**
 * Gets new versions of GeoLite2 while the owner has chosen it. When that fails, the old files stay until they are too
 * old.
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
  saveDownloadProblem(database, 'geolite2', problem);
  await checkLocationDatabases(database, settings, signal);
  renewLocalNetworks(database, settings);
  if (problem !== null) throw new Error(problem);
  return undefined;
};

/** Null when Fleet has the newest versions, else why not. */
async function download(database: Database, settings: WorkerSettings, signal: AbortSignal): Promise<string | null> {
  const { FLEET_DATA_DIRECTORY: dataDirectory, FLEET_MAXMIND_ADDRESS: service } = settings;
  const saved = readMaxmindKeys(settings);
  if (saved.state === 'missing') return 'The keys of MaxMind are missing. Enter them again';
  if (saved.state === 'unreadable') return 'The licence key of MaxMind cannot be opened. Enter it again';
  try {
    if (readDiskState(dataDirectory) !== 'enough') throw new MaxmindError('The disk is nearly full');
    for (const edition of geoLiteEditions) {
      const outcome = await downloadGeoLite({ service, keys: saved.access, edition, dataDirectory, signal });
      if (outcome === 'downloaded') writeLog('info', `The database ${edition} was downloaded`);
    }
  } catch (error) {
    signal.throwIfAborted();
    writeLog('warning', 'GeoLite2 could not be refreshed', { error: describeError(error) });
    if (error instanceof RefusedKeysError) saveRefusedKeys(database, settings, saved.access, error.message);
    return error instanceof MaxmindError ? error.message : 'The databases of MaxMind could not be saved';
  }
  return null;
}
