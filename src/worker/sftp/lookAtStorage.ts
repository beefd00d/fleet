import { eq } from 'drizzle-orm';
import type { SftpLook } from '../../server/checks/observation';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import type { Transaction } from '../../server/database/connection';
import { machine, sftpEndpoint } from '../../server/database/schema';
import { readHealthLimits } from '../../server/machines/healthLimits';
import { saveWhenPossible } from '../../server/saveWhenPossible';
import { requestTask, type TaskOutcome } from '../../server/schedules/schedules';
import { findSftpStop } from '../../server/sftp/findSftpStop';
import { readSftpPassword } from '../../server/sftp/sftpSecret';
import {
  readSftpEndpoint,
  readSftpSnapshot,
  saveSftpSnapshot,
  type SftpEndpoint,
} from '../../server/sftp/sftpSnapshot';
import { endChecks } from '../../server/checks/endChecks';
import { openFleetKeys } from '../../server/ssh/fleetKeys';
import { sftpCheckKeys, type CheckKey, type SftpProblem, type SftpSnapshot } from '../../shared';
import type { MachineReading } from '../readMachine/auditAlone';
import type { SftpClient } from './sftpClient';
import { SftpFailure, withSftp, type SftpLogin } from './sftpSession';

/** The name that the history shows for what a schedule found. */
const worker = 'fleet';

/** What a look found out about the storage. Only what it looked for is in it. */
export interface StorageFinding {
  endpoint?: Partial<Pick<SftpEndpoint, 'readOnly' | 'capacityGb' | 'capacitySource' | 'watchedFolders'>>;
  snapshot?: Partial<SftpSnapshot>;
  /** Why it could not find out what it looked for, although the login works. */
  problem?: string;
}

interface Look {
  limitMilliseconds: number;
  /** Judged from what this look finds. The fingerprint and the login always are. */
  checks: readonly CheckKey[];
  /** What it gives is asked again with the row as it is when it is saved, because the owner can change it meanwhile. */
  work: (
    client: SftpClient,
    endpoint: SftpEndpoint,
    connectMilliseconds: number,
  ) => Promise<(current: SftpEndpoint) => StorageFinding>;
}

function openLogin({ settings }: MachineReading, endpoint: SftpEndpoint): SftpLogin {
  const { machineId, host, port, username, hostKey, authMethod, keyType } = endpoint;
  if (!hostKey) throw new SftpFailure('unreachable', 'The fingerprint is unknown. Read it first');
  const place = { machineId, host, port, username, hostKey };
  if (authMethod === 'password') {
    const password = readSftpPassword(settings, machineId, endpoint);
    if (password !== null) return { ...place, proof: { password } };
    throw new SftpFailure('unreachable', 'The saved password cannot be decrypted. Enter it again');
  }
  try {
    return { ...place, proof: { privateKey: openFleetKeys(settings)[keyType ?? 'ed25519'] } };
  } catch {
    throw new SftpFailure(
      'unreachable',
      "Fleet's own SSH key cannot be decrypted. FLEET_SECRET_KEY is missing or has changed",
    );
  }
}

const isStopped = (status: SftpEndpoint['status']): status is 'refused' | 'host_key_changed' =>
  status === 'refused' || status === 'host_key_changed';

/** A test that did not get as far as the login does not lift the stop: the login that was refused is still the same. */
function describeLoginProblem(problem: SftpProblem | null, status: SftpEndpoint['status']): SftpProblem | null {
  if (problem?.kind !== 'unreachable' || !isStopped(status)) return problem;
  return { ...problem, kind: status, text: `The last test gave no result for the login: ${problem.text}` };
}

const statusOf = { refused: 'refused', host_key_changed: 'host_key_changed', unreachable: 'unreachable' } as const;

/**
 * Logs in once and saves what it found, together with the status and the checks. `isAsked` is the owner, who chose **Test again**: nothing else
 * logs in after a refused login or another fingerprint. Gives the problem, or null.
 */
export async function lookAtStorage(
  reading: MachineReading,
  look: Look,
  { isAsked = false }: { isAsked?: boolean } = {},
): Promise<{ problem: SftpProblem | null } | Extract<TaskOutcome, { skipped: string }>> {
  const { database, settings, signal, machineId } = reading;
  const endpoint = readSftpEndpoint(database, machineId);
  const before = readSftpSnapshot(database, machineId);
  if (!endpoint || !before) return { skipped: 'Fleet has no login for it' };
  const stop = isAsked ? null : findSftpStop(endpoint);
  if (stop) return { skipped: stop };

  let problem: SftpProblem | null = null;
  let isAboutLogin = true;
  let hasLoggedIn = false;
  let describeFinding: (current: SftpEndpoint) => StorageFinding = () => ({});
  try {
    describeFinding = await withSftp(
      openLogin(reading, endpoint),
      { signal, limitMilliseconds: look.limitMilliseconds },
      (client, connectMilliseconds) => look.work(client, endpoint, connectMilliseconds),
    );
  } catch (error) {
    if (!(error instanceof SftpFailure)) throw error;
    // Only the login check lists the folder of the login. What goes wrong later in another look is no fault of the login.
    hasLoggedIn = error.hasLoggedIn;
    isAboutLogin = look.checks.length === 0 || !hasLoggedIn;
    problem = { kind: error.kind, text: error.message, at: new Date().toISOString() };
  }

  const save = (transaction: Transaction) => {
    const current = readSftpEndpoint(transaction, machineId);
    const snapshot = readSftpSnapshot(transaction, machineId);
    const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
    // The owner entered another login meanwhile, about which this look says nothing.
    if (!current || !target || snapshot?.mark !== before.mark || current.hostKey !== endpoint.hostKey) return false;
    // Another login was refused while this one went on, so that it worked before says nothing any more.
    if (isStopped(current.status) && current.status !== endpoint.status) return false;
    const found = describeFinding(current);
    const knownProblem = hasLoggedIn ? problem : describeLoginProblem(problem, current.status);
    const loginProblem = isAboutLogin ? knownProblem : null;
    const status = loginProblem && loginProblem.kind !== 'folder' ? statusOf[loginProblem.kind] : 'working';
    transaction
      .update(sftpEndpoint)
      .set({ ...found.endpoint, status })
      .where(eq(sftpEndpoint.id, current.id))
      .run();
    // Only the login check lists the folder of the login, so nothing else can say that this works again.
    const openProblem = look.checks.length > 0 && snapshot.problem?.kind === 'folder' ? snapshot.problem : null;
    const saved = { ...snapshot, ...found.snapshot, problem: loginProblem ?? openProblem };
    saveSftpSnapshot(transaction, machineId, saved);
    const sftp: SftpLook = {
      loginProblem: saved.problem,
      problem: problem?.text ?? found.problem ?? null,
      space: saved.space,
      capacityGb: found.endpoint?.capacityGb ?? current.capacityGb,
      fullPercent: readHealthLimits(transaction).diskPercent,
      folders: found.endpoint?.watchedFolders ?? current.watchedFolders,
      folderProblems: saved.folderProblems,
      foldersWithClosedParts: saved.foldersWithClosedParts,
    };
    const subject = {
      ...readSubject(transaction, settings, {
        machine: target,
        audit: { problem: 'SFTP storage is only a login, so Fleet reads nothing else there' },
        outside: { answers: [], problems: [], notChecked: [] },
        now: new Date(),
      }),
      sftp,
    };
    // It got in, so the finding that it could not is wrong. An unknown result alone would keep it.
    if (hasLoggedIn && isStopped(current.status))
      endChecks(transaction, machineId, ['sftp_host_key', 'sftp_login'], 'As expected again');
    saveResults(transaction, subject, {
      keys: isStopped(status) ? sftpCheckKeys : ['sftp_host_key', 'sftp_login', ...look.checks],
    });
    // Nothing was looked at while it was away or stopped.
    if (look.checks.length === 0 && status === 'working' && current.status !== 'working') {
      requestTask(transaction, { taskKey: 'sftp_folders_check', machineId, actor: worker });
      requestTask(transaction, { taskKey: 'sftp_space_check', machineId, actor: worker });
    }
    return true;
  };
  const isSaved = await saveWhenPossible(() => database.transaction(save, { behavior: 'immediate' }), signal);
  return isSaved === false ? { skipped: 'Its login was changed or refused in the meantime' } : { problem };
}

/** For a scheduled task, which did its work when it learned that the storage does not answer. */
export const asTaskOutcome = (outcome: Awaited<ReturnType<typeof lookAtStorage>>): TaskOutcome =>
  'skipped' in outcome ? outcome : undefined;
