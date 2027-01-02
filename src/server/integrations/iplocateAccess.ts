import { eq } from 'drizzle-orm';
import {
  lookupCheckSchema,
  iplocateKeySchema,
  type ChangeResult,
  type LookupCheck,
  type IplocateKey,
  type SavedKeysState,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { addressLookup, machine } from '../database/schema';
import { recordEvent } from '../events/events';
import { readFallbackDatabase, renewPlaces } from '../locations/fallbackDatabase';
import { writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { requestTask } from '../schedules/schedules';
import type { WorkerSettings } from '../settings';
import { askIplocate, IplocateError } from './iplocate';
import { bringItemBack } from '../setup/skippedItems';
import { defineSealedAccess, type AccessSettings } from './sealedAccess';

const checkKey = 'iplocate_check';
/** A public DNS server of Google, so that a test says nothing about the owner. */
const testedAddress = '8.8.8.8';

export type IplocateSettings = AccessSettings & Pick<WorkerSettings, 'FLEET_IPLOCATE_ADDRESS'>;

const iplocateKey = defineSealedAccess({
  fileName: 'iplocate',
  label: 'The iplocate.io API key',
  schema: iplocateKeySchema,
});
export const readIplocateKey = iplocateKey.read;

export const readIplocateCheck = (database: Reader) => readSavedSetting(database, checkKey, lookupCheckSchema);

const describeCheck = (problem: string | null): LookupCheck => ({
  checkedAt: new Date().toISOString(),
  problems: problem === null ? [] : [problem],
});

/** For the page: everything but the key. */
export function readIplocateAccess(
  database: Reader,
  settings: IplocateSettings,
): { state: SavedKeysState; check: LookupCheck | null } {
  const { state } = readIplocateKey(settings);
  return { state, check: state === 'set' ? readIplocateCheck(database) : null };
}

/** Null when the service answers with this key, else why not. */
async function tryKey({ key }: IplocateKey, settings: IplocateSettings): Promise<string | null> {
  try {
    const { country } = await askIplocate({ service: settings.FLEET_IPLOCATE_ADDRESS, key, address: testedAddress });
    return country === null ? 'iplocate.io sent a response that Fleet does not understand' : null;
  } catch (error) {
    if (!(error instanceof IplocateError)) throw error;
    writeLog('warning', 'iplocate.io could not be contacted', { error: error.message });
    return error.message;
  }
}

/** Saves the key when a test with it works. The worker then looks up the addresses of the machines. */
export async function saveIplocateKey(
  database: Database,
  settings: IplocateSettings,
  access: IplocateKey,
  actor: string,
): Promise<ChangeResult> {
  // Refuses with the reason, before the key is sent anywhere.
  if (!settings.FLEET_SECRET_KEY) return iplocateKey.save(settings, access);
  const problem = await tryKey(access, settings);
  if (problem !== null) return { ok: false, problem };
  return iplocateKey.save(settings, access, () =>
    database.transaction((transaction) => {
      writeSavedSetting(transaction, checkKey, describeCheck(null));
      bringItemBack(transaction, 'location_lookup');
      recordKeyEvent(transaction, 'Saved', actor);
      requestTask(transaction, { taskKey: 'specs_refresh', machineId: null, actor });
    }),
  );
}

/** Tests the saved key again. */
export async function testIplocateKey(database: Database, settings: IplocateSettings): Promise<ChangeResult> {
  const saved = readIplocateKey(settings);
  if (saved.state !== 'set') return { ok: false, problem: 'Enter the iplocate.io API key first' };
  const problem = await tryKey(saved.access, settings);
  if (isStillInUse(settings, saved.access)) writeSavedSetting(database, checkKey, describeCheck(problem));
  return problem === null ? { ok: true } : { ok: false, problem };
}

/** Removes the key with everything that Fleet learned with it. */
export function removeIplocateKey(database: Database, settings: IplocateSettings, actor: string): ChangeResult {
  const forgetAnswers = () =>
    database.transaction((transaction) => {
      transaction.delete(addressLookup).where(eq(addressLookup.source, 'iplocate')).run();
      transaction
        .update(machine)
        .set({ detectedLocation: null })
        .where(eq(machine.detectedLocationSource, 'iplocate'))
        .run();
    });
  forgetAnswers();
  database.transaction((transaction) => {
    recordKeyEvent(transaction, 'Removed', actor);
    // It fills in the networks again from GeoLite2, when that is in use.
    if (readFallbackDatabase(transaction) === 'geolite2') {
      requestTask(transaction, { taskKey: 'geolite_refresh', machineId: null, actor });
    }
  });
  // Last, as with the other keys.
  iplocateKey.remove(settings);
  // The worker can have saved one more answer until then.
  forgetAnswers();
  renewPlaces(database, settings);
  return { ok: true };
}

/** False when the owner replaced or removed the key while a request was on its way. */
export function isStillInUse(settings: IplocateSettings, { key }: IplocateKey): boolean {
  const saved = readIplocateKey(settings);
  return saved.state === 'set' && saved.access.key === key;
}

/** Remembers how a lookup went, so that the page of the integrations shows it. */
export function saveLookupOutcome(database: Database, problem: string | null) {
  if (problem === null && readIplocateCheck(database)?.problems.length === 0) return;
  writeSavedSetting(database, checkKey, describeCheck(problem));
}

const recordKeyEvent = (database: Pick<Database, 'insert'>, action: 'Saved' | 'Removed', actor: string) =>
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: `${action} the iplocate.io API key`,
    actor,
  });
