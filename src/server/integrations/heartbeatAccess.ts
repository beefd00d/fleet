import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  describeShown,
  heartbeatAddressSchema,
  heartbeatCheckSchema,
  type ChangeResult,
  type HeartbeatCheck,
  type SavedKeysState,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { integrationState } from '../database/schema';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readSchedule } from '../schedules/schedules';
import type { SecretSettings } from '../secrets/queuedLogins';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn } from '../settings';
import { bringItemBack } from '../setup/skippedItems';
import { sendSignal } from './heartbeat';
import { readOffsetMinutes } from '../timezone';

const checkKey = 'heartbeat_check';
const integration = 'heartbeat';

type SavedAddress = { state: 'missing' } | { state: 'unreadable' } | { state: 'set'; address: string };

const addressFileIn = (settings: SecretSettings) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), 'heartbeat');

/** Read from the file each time, so that a new address also works in the worker at once. */
export function readHeartbeatAddress(settings: SecretSettings): SavedAddress {
  const file = addressFileIn(settings);
  if (!existsSync(file)) return { state: 'missing' };
  if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
  try {
    return { state: 'set', address: heartbeatAddressSchema.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)) };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The heartbeat ping URL cannot be decrypted', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

const readCheck = (database: Reader) => readSavedSetting(database, checkKey, heartbeatCheckSchema);
const describeCheck = (problem: string | null): HeartbeatCheck => ({
  checkedAt: new Date().toISOString(),
  problems: problem === null ? [] : [problem],
});

export interface HeartbeatAccess {
  state: SavedKeysState;
  /** The last test, with what the newer signals of the schedule have said since. */
  check: HeartbeatCheck | null;
  /** How often Fleet sends a signal, in words. Null while the schedule is off. */
  interval: string | null;
  lastSentAt: Date | null;
}

/** For the page: everything but the address. */
export function readHeartbeatAccess(database: Reader, settings: SecretSettings): HeartbeatAccess {
  const { state } = readHeartbeatAddress(settings);
  const schedule = readSchedule(database, 'heartbeat_send');
  const poll = database.select().from(integrationState).where(eq(integrationState.integration, integration)).get();
  const isSet = state === 'set';
  const check = isSet ? readCheck(database) : null;
  const hasArrivedSince = Boolean(check && poll?.lastSuccessAt && poll.lastSuccessAt > new Date(check.checkedAt));
  // A test by hand can be newer than the last run.
  const isRunNewer = Boolean(check && poll?.lastAttemptAt && poll.lastAttemptAt >= new Date(check.checkedAt));
  const problems = poll?.problem && isRunNewer ? [poll.problem] : hasArrivedSince ? [] : (check?.problems ?? []);
  return {
    state,
    check: check && { ...check, problems },
    interval: schedule.enabled ? describeShown(schedule, readOffsetMinutes()).toLowerCase() : null,
    lastSentAt: (isSet && poll?.lastSuccessAt) || null,
  };
}

/** Saves the address after a test signal has arrived there. */
export async function saveHeartbeat(
  database: Database,
  settings: SecretSettings,
  address: string,
  actor: string,
): Promise<ChangeResult> {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) {
    return {
      ok: false,
      problem: 'Fleet has no key to encrypt secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
    };
  }
  const problem = await sendSignal(address);
  if (problem !== null) return { ok: false, problem };
  writeSealedFile(addressFileIn(settings), address, secretKey, () =>
    database.transaction((transaction) => {
      writeSavedSetting(transaction, checkKey, describeCheck(null));
      bringItemBack(transaction, 'heartbeat');
      // It was about the address of before.
      transaction
        .update(integrationState)
        .set({ problem: null, lastSuccessAt: new Date() })
        .where(eq(integrationState.integration, integration))
        .run();
      recordHeartbeatEvent(transaction, 'Saved', actor);
    }),
  );
  return { ok: true };
}

/** Sends a signal to the address that is in use. */
export async function testHeartbeat(database: Database, settings: SecretSettings): Promise<ChangeResult> {
  const saved = readHeartbeatAddress(settings);
  if (saved.state !== 'set') return { ok: false, problem: 'Enter the ping URL first' };
  const problem = await sendSignal(saved.address);
  writeSavedSetting(database, checkKey, describeCheck(problem));
  return problem === null ? { ok: true } : { ok: false, problem };
}

export function removeHeartbeat(database: Database, settings: SecretSettings, actor: string): ChangeResult {
  recordHeartbeatEvent(database, 'Removed', actor);
  // Last, because it also works on a full disk, where the event does not.
  rmSync(addressFileIn(settings), { force: true });
  return { ok: true };
}

const recordHeartbeatEvent = (database: Pick<Database, 'insert'>, action: 'Saved' | 'Removed', actor: string) =>
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: `${action} the heartbeat ping URL`,
    actor,
  });
