import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  describeSftpSpace,
  findFolderProblem,
  isFolderLate,
  toRfc4716,
  type JobType,
  type SftpPublicKeys,
} from '../../shared';
import type { Reader } from '../database/connection';
import { job, jobStep, machine } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { fingerprintOf } from '../ssh/fingerprint';
import { readFleetPublicKeys } from '../ssh/fleetKeys';
import { readSftpPassword, type SftpSettings } from './sftpSecret';
import { readSftpEndpoint, readSftpSnapshot } from './sftpSnapshot';
import { isActiveStorage } from './sftpStorage';

const storageJobs: JobType[] = ['read_sftp_host_key', 'test_sftp_login'];
const formatIso = (text: string) => formatMoment(new Date(text));

function readLastJob(database: Reader, machineId: string) {
  const row = database
    .select()
    .from(job)
    .where(and(eq(job.machineId, machineId), inArray(job.type, storageJobs)))
    .orderBy(desc(job.createdAt), desc(job.id))
    .limit(1)
    .get();
  if (!row) return null;
  const step = database.select().from(jobStep).where(eq(jobStep.jobId, row.id)).get();
  return {
    id: row.id,
    isTest: row.type === 'test_sftp_login',
    isActive: row.status === 'queued' || row.status === 'running',
    /** Why it failed, or null. */
    problem: row.status === 'failed' ? (step?.error ?? 'It ended with an error') : null,
  };
}

function readPublicKeys(database: Reader): SftpPublicKeys | null {
  const keys = readFleetPublicKeys(database);
  if (!keys) return null;
  const describe = (openSsh: string) => ({ openSsh, rfc4716: toRfc4716(openSsh) });
  return { ed25519: describe(keys.ed25519), rsa4096: describe(keys.rsa4096) };
}

/** Everything that the tab Storage shows, without the password. Null for a machine that is no SFTP storage in use. */
export function describeSftp(database: Reader, settings: SftpSettings, machineId: string, now = new Date()) {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || !isActiveStorage(database, machineId)) return null;
  const publicKeys = readPublicKeys(database);
  const endpoint = readSftpEndpoint(database, machineId);
  const snapshot = readSftpSnapshot(database, machineId);
  if (!endpoint || !snapshot) return { publicKeys, storage: null };
  const { host, port, username, authMethod, keyType, basePath, hostKey, status, capacityGb } = endpoint;
  const { shownHostKey, problem, lastLogin, space, foundFolders, folderProblems, foldersReadAt } = snapshot;
  return {
    publicKeys,
    storage: {
      access: { host, port, username, authMethod, keyType, basePath },
      status,
      isPasswordMissing: authMethod === 'password' && readSftpPassword(settings, machineId, endpoint) === null,
      /** The one that the owner confirmed. */
      fingerprint: hostKey && fingerprintOf(hostKey),
      /** Read after that, and waiting for the owner. */
      shownFingerprint: shownHostKey && fingerprintOf(shownHostKey),
      job: readLastJob(database, machineId),
      problem: problem && { ...problem, at: formatIso(problem.at) },
      lastLogin: lastLogin && { ...lastLogin, at: formatIso(lastLogin.at) },
      readOnly: endpoint.readOnly,
      capacityGb,
      capacitySource: endpoint.capacitySource,
      /** False until Fleet has asked how full it is, so that nobody enters a size that the server says itself. */
      isSpaceRead: snapshot.spaceReadAt !== null,
      space: space && {
        ...describeSftpSpace(space, capacityGb),
        usedBytes: space.usedBytes,
        isComplete: space.isComplete,
        readAt: formatIso(space.readAt),
      },
      folders: endpoint.watchedFolders.map(({ lastChangeAt, ...folder }) => ({
        ...folder,
        lastChangeAt: lastChangeAt && formatIso(lastChangeAt),
        problem: findFolderProblem(folderProblems, folder.path),
        isLate: isFolderLate({ ...folder, lastChangeAt }, now),
      })),
      foldersReadAt: foldersReadAt && formatIso(foldersReadAt),
      foundFolders,
      /** To suggest where it is. Never looked up for storage at home. */
      place: target.hosting === 'home' ? null : { address: snapshot.address, locationId: target.locationId },
    },
  };
}
export type SftpPage = NonNullable<ReturnType<typeof describeSftp>>;
export type SftpStorage = NonNullable<SftpPage['storage']>;
