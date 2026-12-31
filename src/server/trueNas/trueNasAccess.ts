import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  certificateFingerprintSchema,
  isTrueNas,
  saveTrueNasAccessSchema,
  trueNasCheckKeys,
  type ChangeResult,
  type TrueNasAccessInput,
  type TrustedCertificate,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { checkResult, machine, service, snapshot } from '../database/schema';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readMainRoleCode } from '../machines/mainRole';
import { requestTask } from '../schedules/schedules';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';
import { isTrueNasApp, readTrueNasReading } from './trueNasReading';
import { listTrueNasAddresses, readTrueNasSnapshot, saveTrueNasSnapshot, trueNasKey } from './trueNasSnapshot';

export type KeySettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'>;

const accessSchema = saveTrueNasAccessSchema.omit({ machineId: true }).extend({
  /** Of the certificate that the owner confirmed. The key goes to no other. Null until then. */
  fingerprint: certificateFingerprintSchema.nullable(),
});
export type TrueNasAccess = z.infer<typeof accessSchema>;

type SavedAccess = { state: 'missing' | 'unreadable' } | { state: 'set'; access: TrueNasAccess };

const accessFileOf = (settings: KeySettings, machineId: string) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), `truenas-${machineId}`);

export function readTrueNasAccess(settings: KeySettings, machineId: string): SavedAccess {
  const file = accessFileOf(settings, machineId);
  if (!existsSync(file)) return { state: 'missing' };
  if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
  try {
    return { state: 'set', access: accessSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY))) };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The API key of a TrueNAS system cannot be opened', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

export const noSecretKeyProblem =
  'Fleet has no key to lock secrets with (FLEET_SECRET_KEY). Run install.sh again to get one';
export const notTrueNasProblem = 'This machine no longer exists, or its main role is not TrueNAS';
export const isActiveTrueNas = (database: Reader, machineId: string) =>
  isTrueNas(readMainRoleCode(database, machineId)) &&
  database.select().from(machine).where(eq(machine.id, machineId)).get()?.lifecycle === 'active';

const requestReading = (transaction: Transaction, actor: string) =>
  requestTask(transaction, { taskKey: 'truenas_read', machineId: null, actor });

/** Saves the key and has the worker try it, because the web app itself never contacts TrueNAS. */
export function saveTrueNasAccess(
  database: Database,
  settings: KeySettings,
  { machineId, ...entered }: TrueNasAccessInput,
  actor: string,
): ChangeResult {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) return { ok: false, problem: noSecretKeyProblem };
  return database.transaction(
    (transaction): ChangeResult => {
      if (!isActiveTrueNas(transaction, machineId)) return { ok: false, problem: notTrueNasProblem };
      if (!listTrueNasAddresses(transaction, machineId).includes(entered.address)) {
        return { ok: false, problem: 'This is no address of the machine. Add it on the tab Addresses first' };
      }
      const saved = readTrueNasAccess(settings, machineId);
      const before = saved.state === 'set' ? saved.access : null;
      const isSamePlace = before?.address === entered.address && before.port === entered.port;
      const access: TrueNasAccess = { ...entered, fingerprint: isSamePlace ? before.fingerprint : null };
      writeSealedFile(accessFileOf(settings, machineId), JSON.stringify(access), secretKey, () => {
        recordEvent(transaction, {
          machineId,
          type: 'integration_changed',
          message: `Saved the API key of TrueNAS at ${entered.address}`,
          actor,
        });
        // What the old key or address did wrong says nothing about the new one.
        transaction
          .delete(checkResult)
          .where(and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, 'truenas_access')))
          .run();
        const known = readTrueNasSnapshot(transaction, machineId);
        saveTrueNasSnapshot(
          transaction,
          machineId,
          { data: known?.data ?? null, problem: null },
          known?.readAt ?? new Date(),
        );
        requestReading(transaction, actor);
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

/** Only the certificate that the page showed, and that the last look has seen. */
export function trustTrueNasCertificate(
  database: Database,
  settings: KeySettings,
  { machineId, fingerprint }: TrustedCertificate,
  actor: string,
): ChangeResult {
  return database.transaction(
    (transaction): ChangeResult => {
      const saved = readTrueNasAccess(settings, machineId);
      const { FLEET_SECRET_KEY: secretKey } = settings;
      const shown = readTrueNasSnapshot(transaction, machineId)?.problem?.fingerprint;
      if (saved.state !== 'set' || !secretKey || !isActiveTrueNas(transaction, machineId) || shown !== fingerprint) {
        return { ok: false, problem: 'TrueNAS shows another certificate now. Load the page again and compare it' };
      }
      const access: TrueNasAccess = { ...saved.access, fingerprint };
      writeSealedFile(accessFileOf(settings, machineId), JSON.stringify(access), secretKey, () => {
        recordEvent(transaction, {
          machineId,
          type: 'integration_changed',
          message: `Trusted the certificate of TrueNAS with the fingerprint ${fingerprint}`,
          actor,
        });
        requestReading(transaction, actor);
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

/** Forgets the key and everything that was read with it. */
export function removeTrueNasAccess(
  database: Database,
  settings: KeySettings,
  machineId: string,
  actor: string,
): ChangeResult {
  database.transaction((transaction) => {
    recordEvent(transaction, {
      machineId,
      type: 'integration_changed',
      message: 'Removed the API key of TrueNAS',
      actor,
    });
    transaction
      .delete(snapshot)
      .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, trueNasKey)))
      .run();
    // What Pulse still sees goes on, and is not told again.
    const isInPulse = readTrueNasReading(transaction, machineId) !== null;
    const ended = isInPulse ? (['truenas_access'] as const) : trueNasCheckKeys;
    transaction
      .delete(checkResult)
      .where(and(eq(checkResult.machineId, machineId), inArray(checkResult.checkKey, ended)))
      .run();
    if (!isInPulse) transaction.delete(service).where(isTrueNasApp(machineId)).run();
  });
  // Last, because it also works on a full disk.
  rmSync(accessFileOf(settings, machineId), { force: true });
  return { ok: true };
}
