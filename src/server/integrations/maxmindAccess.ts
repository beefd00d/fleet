import {
  lookupCheckSchema,
  maxmindKeysSchema,
  type ChangeResult,
  type FallbackDatabase,
  type FormChange,
  type LookupCheck,
  type MaxmindKeys,
  type SavedKeysState,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { recordEvent } from '../events/events';
import {
  forgetGeoLite,
  readDownloadProblem,
  readFallbackDatabase,
  saveFallbackDatabase,
} from '../locations/fallbackDatabase';
import { writeLog } from '../log';
import { readSavedSetting, saveFormChange, writeSavedSetting } from '../savedSettings';
import { requestTask } from '../schedules/schedules';
import type { WorkerSettings } from '../settings';
import { bringItemBack } from '../setup/skippedItems';
import { isLocationDatabaseUsable, locationDatabaseFileIn } from './dbIpCityLite';
import { findNewestGeoLite, MaxmindError, readGeoLiteState, type GeoLiteState } from './geoLite';
import { defineSealedAccess, type AccessSettings } from './sealedAccess';

const checkKey = 'maxmind_check';

export type MaxmindSettings = AccessSettings & Pick<WorkerSettings, 'FLEET_MAXMIND_ADDRESS'>;

const maxmindKeys = defineSealedAccess({
  fileName: 'maxmind',
  label: 'The MaxMind license key',
  schema: maxmindKeysSchema,
});
export const readMaxmindKeys = maxmindKeys.read;

export const readMaxmindCheck = (database: Reader) => readSavedSetting(database, checkKey, lookupCheckSchema);
const saveCheck = (database: Pick<Database, 'insert'>, problem: string | null) => {
  const check: LookupCheck = { checkedAt: new Date().toISOString(), problems: problem === null ? [] : [problem] };
  writeSavedSetting(database, checkKey, check);
};

export interface FallbackState {
  chosen: FallbackDatabase;
  /** False until its first download is done. */
  isDbIpReady: boolean;
  geoLite: GeoLiteState;
  /** Why the last download of the chosen database failed, or null. */
  downloadProblem: string | null;
}

/** For the page: everything but the license key. */
export function readMaxmindAccess(
  database: Reader,
  settings: MaxmindSettings,
): { state: SavedKeysState; accountId: string | null; check: LookupCheck | null; fallback: FallbackState } {
  const saved = readMaxmindKeys(settings);
  const directory = settings.FLEET_DATA_DIRECTORY;
  const chosen = readFallbackDatabase(database);
  return {
    state: saved.state,
    accountId: saved.state === 'set' ? saved.access.accountId : null,
    check: saved.state === 'set' ? readMaxmindCheck(database) : null,
    fallback: {
      chosen,
      isDbIpReady: isLocationDatabaseUsable(locationDatabaseFileIn(directory)),
      geoLite: readGeoLiteState(directory, 'GeoLite2-City'),
      downloadProblem: readDownloadProblem(database, chosen),
    },
  };
}

/** Null when MaxMind answers with these keys, else why not. Downloads nothing. */
async function tryKeys(keys: MaxmindKeys, settings: MaxmindSettings): Promise<string | null> {
  try {
    await findNewestGeoLite({ service: settings.FLEET_MAXMIND_ADDRESS, keys, edition: 'GeoLite2-City' });
    return null;
  } catch (error) {
    if (!(error instanceof MaxmindError)) throw error;
    writeLog('warning', 'MaxMind could not be contacted', { error: error.message });
    return error.message;
  }
}

/** Saves the keys when a test with them works. */
export async function saveMaxmindKeys(
  database: Database,
  settings: MaxmindSettings,
  keys: MaxmindKeys,
  actor: string,
): Promise<ChangeResult> {
  // Refuses with the reason, before the keys are sent anywhere.
  if (!settings.FLEET_SECRET_KEY) return maxmindKeys.save(settings, keys);
  const problem = await tryKeys(keys, settings);
  if (problem !== null) return { ok: false, problem };
  return maxmindKeys.save(settings, keys, () =>
    database.transaction((transaction) => {
      saveCheck(transaction, null);
      bringItemBack(transaction, 'location_lookup');
      recordChange(transaction, 'Saved the MaxMind license key', actor);
      requestWhenChosen(transaction, actor);
    }),
  );
}

/** Tests the saved keys again, and lets the worker try a download that failed before. */
export async function testMaxmindKeys(
  database: Database,
  settings: MaxmindSettings,
  actor: string,
): Promise<ChangeResult> {
  const saved = readMaxmindKeys(settings);
  if (saved.state !== 'set') return { ok: false, problem: 'Enter the MaxMind account ID and license key first' };
  const problem = await tryKeys(saved.access, settings);
  if (isStillInUse(settings, saved.access)) {
    saveCheck(database, problem);
    if (problem === null) requestWhenChosen(database, actor);
  }
  return problem === null ? { ok: true } : { ok: false, problem };
}

const requestWhenChosen = (database: Database | Transaction, actor: string) => {
  if (readFallbackDatabase(database) === 'geolite2') {
    requestTask(database, { taskKey: 'geolite_refresh', machineId: null, actor });
  }
};

/** Removes the keys. Without them Fleet cannot renew GeoLite2 as its license asks, so DB-IP is chosen again. */
export function removeMaxmindKeys(database: Database, settings: MaxmindSettings, actor: string): ChangeResult {
  const wasChosen = readFallbackDatabase(database) === 'geolite2';
  database.transaction((transaction) => {
    if (wasChosen) chooseDbIp(transaction, actor);
    recordChange(transaction, 'Removed the MaxMind license key', actor);
  });
  forgetGeoLite(database, settings);
  // Last, as with the other keys.
  maxmindKeys.remove(settings);
  return { ok: true };
}

function chooseDbIp(transaction: Pick<Database, 'insert'>, actor: string) {
  saveFallbackDatabase(transaction, 'db-ip');
  recordChange(transaction, 'Chose DB-IP City Lite as the fallback database for locations', actor);
  // Its file was not refreshed while GeoLite2 was in use.
  requestTask(transaction, { taskKey: 'location_database_refresh', machineId: null, actor });
}

/** Changes which database answers when iplocate.io does not. */
export const chooseFallbackDatabase = (
  database: Database,
  settings: MaxmindSettings,
  change: FormChange<FallbackDatabase>,
  actor: string,
): ChangeResult =>
  saveFormChange(change, readFallbackDatabase(database), (chosen) => {
    if (chosen === 'db-ip') {
      database.transaction((transaction) => chooseDbIp(transaction, actor));
      forgetGeoLite(database, settings);
      return { ok: true };
    }
    const problem = findKeysProblem(database, settings);
    if (problem !== null) return { ok: false, problem };
    database.transaction((transaction) => {
      saveFallbackDatabase(transaction, 'geolite2');
      bringItemBack(transaction, 'location_lookup');
      recordChange(transaction, 'Chose MaxMind GeoLite2 as the fallback database for locations', actor);
      requestTask(transaction, { taskKey: 'geolite_refresh', machineId: null, actor });
    });
    return { ok: true };
  });

/** Why GeoLite2 cannot be chosen now. */
function findKeysProblem(database: Reader, settings: MaxmindSettings): string | null {
  const { state } = readMaxmindKeys(settings);
  if (state === 'missing') return 'GeoLite2 needs a MaxMind account ID and license key. Save them first';
  if (state === 'unreadable') return 'The MaxMind license key cannot be decrypted. Enter it again first';
  const check = readMaxmindCheck(database);
  if (!check) return 'The MaxMind keys have not been tested yet. Test them first';
  const [problem] = check.problems;
  return problem === undefined ? null : `The last test of the MaxMind keys failed: ${problem}. Test them again first`;
}

/** False when the owner replaced or removed the keys while a request was on its way. */
function isStillInUse(settings: MaxmindSettings, { accountId, licenseKey }: MaxmindKeys): boolean {
  const saved = readMaxmindKeys(settings);
  return saved.state === 'set' && saved.access.accountId === accountId && saved.access.licenseKey === licenseKey;
}

/** Shows a download that MaxMind refused also as a test of the keys that failed. */
export function saveRefusedKeys(database: Database, settings: MaxmindSettings, keys: MaxmindKeys, problem: string) {
  if (isStillInUse(settings, keys)) saveCheck(database, problem);
}

const recordChange = (database: Pick<Database, 'insert'>, message: string, actor: string) =>
  recordEvent(database, { machineId: null, type: 'integration_changed', message, actor });
