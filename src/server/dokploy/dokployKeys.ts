import { and, eq, inArray } from 'drizzle-orm';
import {
  dokployCheckSchema,
  type ChangeResult,
  type DokployAccess,
  type DokployCheck,
  type DokployKeys,
  type SavedKeysState,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { job } from '../database/schema';
import { recordEvent } from '../events/events';
import { formatMoment } from '../formatMoment';
import type { AccessSettings } from '../integrations/sealedAccess';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { saveNotConnected } from '../services/saveDokployServices';
import type { WorkerSettings } from '../settings';
import { dokployReadAccess, dokploySetupAccess, readDokployPlace } from './dokployAccess';

const checkKey = 'dokploy_check';

export const noPlaceProblem =
  'Fleet does not know where Dokploy is. Run install.sh again for the central machine, as for an update';
export const unreadableKeysProblem =
  'The keys of Dokploy cannot be opened. Enter them again in Settings > Integrations';

export type DokploySettings = AccessSettings & Pick<WorkerSettings, 'FLEET_HOST_DIRECTORY'>;

/** Fleet uses them only as a pair, so one alone counts as none. */
export function describeKeys(settings: AccessSettings): SavedKeysState {
  const states = [dokployReadAccess, dokploySetupAccess].map(({ read }) => read(settings).state);
  if (states.includes('missing')) return 'missing';
  return states.includes('unreadable') ? 'unreadable' : 'set';
}

/** Null when they are missing or cannot be opened. */
export function readSavedKeys(settings: AccessSettings): DokployKeys | null {
  const [read, setup] = [dokployReadAccess.read(settings), dokploySetupAccess.read(settings)];
  return read.state === 'set' && setup.state === 'set'
    ? { readKey: read.access.key, setupKey: setup.access.key }
    : null;
}

const readCheck = (database: Reader) => readSavedSetting(database, checkKey, dokployCheckSchema);

/** For the page. Never has the keys. */
export function describeDokploy(database: Reader, settings: DokploySettings) {
  const state = describeKeys(settings);
  const check = state === 'set' ? readCheck(database) : null;
  return {
    state,
    panelAddress: readDokployPlace(settings)?.panelAddress ?? null,
    check: check && { ...check, checkedAt: formatMoment(new Date(check.checkedAt)) },
  };
}

export const isDokployReady = (database: Reader, settings: AccessSettings): boolean =>
  describeKeys(settings) === 'set' && readCheck(database)?.problems.length === 0;

/** Saves both keys with the result of their test, and the address at which they were tested. */
export function saveTestedKeys(
  database: Database,
  settings: AccessSettings,
  { address, keys, isNew }: { address: DokployAccess['address']; keys: DokployKeys; isNew: boolean },
): ChangeResult {
  const saved = dokployReadAccess.save(settings, { address, key: keys.readKey });
  if (!saved.ok) return saved;
  return dokploySetupAccess.save(settings, { address, key: keys.setupKey }, () =>
    database.transaction((transaction) => {
      saveCheck(transaction, []);
      if (!isNew) return;
      recordEvent(transaction, {
        machineId: null,
        type: 'integration_changed',
        message: 'Saved the keys of Dokploy',
        actor: 'fleet',
      });
    }),
  );
}

export function saveCheck(database: Pick<Database, 'insert'>, problems: string[]) {
  const check: DokployCheck = { checkedAt: new Date().toISOString(), problems };
  writeSavedSetting(database, checkKey, check);
}

/** Whether a job tests keys now. It saves them at its end. */
export const isTestingKeys = (database: Reader): boolean =>
  database
    .select({ id: job.id })
    .from(job)
    .where(and(eq(job.type, 'test_dokploy_keys'), inArray(job.status, ['queued', 'running'])))
    .get() !== undefined;

export function removeKeys(database: Database, settings: AccessSettings, actor: string): ChangeResult {
  if (isTestingKeys(database)) {
    return {
      ok: false,
      problem: 'Fleet tests keys of Dokploy at the moment. Try again when that has ended, or cancel that job first',
    };
  }
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: 'Removed the keys of Dokploy',
    actor,
  });
  // Last, because it also works on a full disk, where the event does not.
  dokploySetupAccess.remove(settings);
  dokployReadAccess.remove(settings);
  saveNotConnected(database);
  return { ok: true };
}
