import { rmSync } from 'node:fs';
import { and, eq, inArray } from 'drizzle-orm';
import {
  mostWatchedFolders,
  notLookedAt,
  sftpCheckKeys,
  sftpTaskKeys,
  type ChangeResult,
  type CheckKey,
  type ConfirmedSftpHostKey,
  type FolderToWatch,
  type JobType,
  type SftpAccessInput,
  type SftpCapacity,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { checkResult, machine, sftpEndpoint, taskRequest } from '../database/schema';
import { recordEvent } from '../events/events';
import { busyProblem, queueJob, type JobStarted } from '../jobs/changeJobs';
import { hasJobAhead } from '../jobs/runningJobs';
import { requestTask } from '../schedules/schedules';
import { fingerprintOf } from '../ssh/fingerprint';
import { readFleetPublicKeys } from '../ssh/fleetKeys';
import { readSftpPassword, secretFileOf, writeSftpPassword, type SftpSettings } from './sftpSecret';
import {
  emptySftpSnapshot,
  forgetSftpSnapshot,
  readSftpEndpoint,
  readSftpSnapshot,
  saveSftpSnapshot,
  type SftpEndpoint,
} from './sftpSnapshot';

const noSecretKeyProblem = 'Fleet has no key to lock secrets with (FLEET_SECRET_KEY). Run install.sh again to get one';
const noStorageProblem = 'This machine no longer exists, or it is no SFTP storage in use';
const noLoginProblem = 'Fleet has no login for this storage. Enter it first';

export const isActiveStorage = (database: Reader, machineId: string) => {
  const row = database.select().from(machine).where(eq(machine.id, machineId)).get();
  return row?.kind === 'sftp' && row.lifecycle === 'active';
};

export const forgetChecks = (transaction: Transaction, machineId: string, keys: readonly CheckKey[] = sftpCheckKeys) =>
  transaction
    .delete(checkResult)
    .where(and(eq(checkResult.machineId, machineId), inArray(checkResult.checkKey, [...keys])))
    .run();

const updateEndpoint = (
  transaction: Transaction,
  machineId: string,
  values: Partial<typeof sftpEndpoint.$inferInsert>,
) => transaction.update(sftpEndpoint).set(values).where(eq(sftpEndpoint.machineId, machineId)).run();

const describeLogin = ({ username, host, port }: Pick<SftpEndpoint, 'username' | 'host' | 'port'>) =>
  `${username} at ${host}, port ${port}`;

/**
 * Saves the login and has the worker ask for the fingerprint, because the web app never contacts the storage. Nothing is logged in before
 * the owner has compared it. What Fleet knew of another login is forgotten.
 */
export function saveSftpAccess(
  database: Database,
  settings: SftpSettings,
  { machineId, password, ...entered }: SftpAccessInput,
  actor: string,
): JobStarted {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) return { ok: false, problem: noSecretKeyProblem };
  const result = database.transaction(
    (transaction): JobStarted => {
      if (!isActiveStorage(transaction, machineId)) return { ok: false, problem: noStorageProblem };
      if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
      if (entered.authMethod === 'fleet_key' && !readFleetPublicKeys(transaction)) {
        return { ok: false, problem: 'Fleet has no SSH key yet. The worker makes it when it starts' };
      }
      if (
        entered.authMethod === 'password' &&
        password === null &&
        readSftpPassword(settings, machineId, entered) === null
      ) {
        return {
          ok: false,
          problem: 'Enter the password. Fleet sends the one that it has to no other host, port or user',
        };
      }
      const before = readSftpEndpoint(transaction, machineId);
      const isSamePlace = before?.host === entered.host && before.port === entered.port;
      const hostKey = isSamePlace ? before.hostKey : null;
      const isSameFolder = isSamePlace && before.basePath === entered.basePath && before.username === entered.username;
      const values = {
        ...entered,
        hostKey,
        status: 'untested' as const,
        readOnly: null,
        capacityGb: before?.capacitySource === 'entered' ? before.capacityGb : null,
        capacitySource: before?.capacitySource === 'entered' ? before.capacitySource : null,
        watchedFolders: (before?.watchedFolders ?? []).map((folder) =>
          isSameFolder ? folder : { ...folder, lastChangeAt: null },
        ),
      };
      let jobId = '';
      const saveRest = () => {
        transaction
          .insert(sftpEndpoint)
          .values({ machineId, ...values })
          .onConflictDoUpdate({ target: sftpEndpoint.machineId, set: values })
          .run();
        saveSftpSnapshot(transaction, machineId, emptySftpSnapshot());
        forgetChecks(transaction, machineId);
        recordEvent(transaction, {
          machineId,
          type: 'sftp_changed',
          message: `Saved the SFTP login ${describeLogin(entered)}, with ${entered.authMethod === 'password' ? 'a password' : "Fleet's key"}`,
          actor,
        });
        jobId = queueJob(transaction, hostKey ? 'test_sftp_login' : 'read_sftp_host_key', machineId, {});
      };
      if (password === null) saveRest();
      else
        writeSftpPassword({ ...settings, FLEET_SECRET_KEY: secretKey }, machineId, { ...entered, password }, saveRest);
      return { ok: true, jobId };
    },
    { behavior: 'immediate' },
  );
  if (result.ok && entered.authMethod === 'fleet_key') rmSync(secretFileOf(settings, machineId), { force: true });
  return result;
}

function startJob(
  database: Database,
  machineId: string,
  type: Extract<JobType, 'read_sftp_host_key' | 'test_sftp_login'>,
  findProblem: (endpoint: SftpEndpoint) => string | null,
): JobStarted {
  return database.transaction(
    (transaction): JobStarted => {
      const endpoint = readSftpEndpoint(transaction, machineId);
      if (!isActiveStorage(transaction, machineId)) return { ok: false, problem: noStorageProblem };
      if (!endpoint) return { ok: false, problem: noLoginProblem };
      if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
      const problem = findProblem(endpoint);
      return problem ? { ok: false, problem } : { ok: true, jobId: queueJob(transaction, type, machineId, {}) };
    },
    { behavior: 'immediate' },
  );
}

/** Without a login, so it is always possible. */
export const startSftpHostKeyReading = (database: Database, machineId: string) =>
  startJob(database, machineId, 'read_sftp_host_key', () => null);

/** **Test again**: the only way back after a refused login or another fingerprint. */
export const startSftpTest = (database: Database, machineId: string) =>
  startJob(database, machineId, 'test_sftp_login', ({ hostKey }) =>
    hostKey ? null : 'Compare the fingerprint first. Fleet does not log in before that',
  );

/** Only the fingerprint that the page showed and that the worker read last. */
export function confirmSftpHostKey(
  database: Database,
  { machineId, fingerprint }: ConfirmedSftpHostKey,
  actor: string,
): JobStarted {
  return database.transaction(
    (transaction): JobStarted => {
      const endpoint = readSftpEndpoint(transaction, machineId);
      const snapshot = readSftpSnapshot(transaction, machineId);
      const shown = snapshot?.shownHostKey;
      if (!endpoint || !isActiveStorage(transaction, machineId)) return { ok: false, problem: noStorageProblem };
      if (!shown || fingerprintOf(shown) !== fingerprint) {
        return { ok: false, problem: 'The storage shows another fingerprint now. Load the page again and compare it' };
      }
      if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
      updateEndpoint(transaction, machineId, { hostKey: shown, status: 'untested' });
      saveSftpSnapshot(transaction, machineId, { ...snapshot, shownHostKey: null, problem: null });
      recordEvent(transaction, {
        machineId,
        type: 'sftp_changed',
        message: `Confirmed the fingerprint ${fingerprint} of ${endpoint.host}`,
        actor,
      });
      return { ok: true, jobId: queueJob(transaction, 'test_sftp_login', machineId, {}) };
    },
    { behavior: 'immediate' },
  );
}

function changeEndpoint(
  database: Database,
  machineId: string,
  change: (transaction: Transaction, endpoint: SftpEndpoint) => ChangeResult,
): ChangeResult {
  return database.transaction(
    (transaction): ChangeResult => {
      const endpoint = readSftpEndpoint(transaction, machineId);
      return endpoint ? change(transaction, endpoint) : { ok: false, problem: noLoginProblem };
    },
    { behavior: 'immediate' },
  );
}

/** Adds a folder, or changes how the one with this path is watched. */
export const watchFolder = (database: Database, { machineId, ...wanted }: FolderToWatch, actor: string) =>
  changeEndpoint(database, machineId, (transaction, { watchedFolders }) => {
    const known = watchedFolders.find(({ path }) => path === wanted.path);
    if (!known && watchedFolders.length >= mostWatchedFolders) {
      return { ok: false, problem: `Fleet watches at most ${mostWatchedFolders} folders of one storage` };
    }
    const folder = { ...wanted, lastChangeAt: known?.lastChangeAt ?? null };
    updateEndpoint(transaction, machineId, {
      watchedFolders: known ? watchedFolders.map((one) => (one === known ? folder : one)) : [...watchedFolders, folder],
    });
    const snapshot = readSftpSnapshot(transaction, machineId);
    if (!known && snapshot) {
      const others = snapshot.folderProblems.filter(({ path }) => path !== folder.path);
      const folderProblems = [...others, { path: folder.path, text: notLookedAt }];
      saveSftpSnapshot(transaction, machineId, { ...snapshot, folderProblems });
    }
    recordEvent(transaction, {
      machineId,
      type: 'sftp_changed',
      message: `${known ? 'Changed how' : 'Started to watch'} the folder ${wanted.path}${known ? ' is watched' : ''}`,
      actor,
    });
    requestTask(transaction, { taskKey: 'sftp_folders_check', machineId, actor });
    return { ok: true };
  });

export const unwatchFolder = (
  database: Database,
  { machineId, path }: { machineId: string; path: string },
  actor: string,
) =>
  changeEndpoint(database, machineId, (transaction, { watchedFolders }) => {
    const rest = watchedFolders.filter((folder) => folder.path !== path);
    if (rest.length === watchedFolders.length) return { ok: false, problem: 'This folder is no longer on the list' };
    updateEndpoint(transaction, machineId, { watchedFolders: rest });
    recordEvent(transaction, {
      machineId,
      type: 'sftp_changed',
      message: `Stopped watching the folder ${path}`,
      actor,
    });
    requestTask(transaction, { taskKey: 'sftp_folders_check', machineId, actor });
    return { ok: true };
  });

/** Only where the server does not say it. */
export const saveSftpCapacity = (database: Database, { machineId, capacityGb }: SftpCapacity, actor: string) =>
  changeEndpoint(database, machineId, (transaction, { capacitySource }) => {
    if (capacitySource === 'detected') {
      return { ok: false, problem: 'The server says itself how large the storage is' };
    }
    updateEndpoint(transaction, machineId, { capacityGb, capacitySource: 'entered' });
    // It was judged by the size before.
    forgetChecks(transaction, machineId, ['sftp_space']);
    recordEvent(transaction, {
      machineId,
      type: 'sftp_changed',
      message: `Entered ${capacityGb} GB as the size of the storage`,
      actor,
    });
    requestTask(transaction, { taskKey: 'sftp_space_check', machineId, actor });
    return { ok: true };
  });

/** Forgets the login and everything that was read with it. Nothing changes on the storage. */
export function removeSftpAccess(
  database: Database,
  settings: SftpSettings,
  machineId: string,
  actor: string,
): ChangeResult {
  const result = database.transaction(
    (transaction): ChangeResult => {
      const endpoint = readSftpEndpoint(transaction, machineId);
      if (!endpoint) return { ok: false, problem: noLoginProblem };
      if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
      recordEvent(transaction, {
        machineId,
        type: 'sftp_changed',
        message: `Removed the SFTP login ${describeLogin(endpoint)}`,
        actor,
      });
      transaction.delete(sftpEndpoint).where(eq(sftpEndpoint.machineId, machineId)).run();
      forgetSftpSnapshot(transaction, machineId);
      // Nothing would ever start them, and the page would wait for them.
      transaction
        .delete(taskRequest)
        .where(and(eq(taskRequest.machineId, machineId), inArray(taskRequest.taskKey, [...sftpTaskKeys])))
        .run();
      forgetChecks(transaction, machineId);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
  // Last, because it also works on a full disk.
  if (result.ok) rmSync(secretFileOf(settings, machineId), { force: true });
  return result;
}
