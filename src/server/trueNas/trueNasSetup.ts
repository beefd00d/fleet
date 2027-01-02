import { and, eq } from 'drizzle-orm';
import {
  decideConnection,
  describeTemporaryKey,
  findUndecided,
  listCandidates,
  trueNasSetupJob,
  type TrueNasJob,
  type TrueNasLook,
  type TrueNasPlace,
  type TrueNasPreviewStart,
  type TrueNasSetupStart,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { job, jobStep } from '../database/schema';
import { busyProblem, queueJob, recordJobEvent, withLogin, type JobStarted } from '../jobs/changeJobs';
import { jobParametersSchema } from '../jobs/jobParameters';
import { hasJobAhead } from '../jobs/runningJobs';
import { isLoginLeft, type SecretSettings } from '../secrets/queuedLogins';
import { isActiveTrueNas, noSecretKeyProblem, notTrueNasProblem } from './trueNasAccess';
import { listTrueNasAddresses } from './trueNasSnapshot';

interface Options {
  actor: string;
  settings: SecretSettings;
}

const lookGoneProblem = 'This check no longer exists. Start again';

/** Why neither a look nor a setup can start, or null. */
function findStartProblem(database: Reader, { machineId, address }: { machineId: string; address: string }) {
  if (!isActiveTrueNas(database, machineId)) return notTrueNasProblem;
  if (!listTrueNasAddresses(database, machineId).includes(address)) {
    return 'This address does not belong to the machine. Add it on the Addresses tab first';
  }
  return hasJobAhead(database, machineId) ? busyProblem : null;
}

/** Reads the certificate, for the owner to compare. Fleet has no key yet, and sends nothing. */
export const startCertificateReading = (
  database: Database,
  { machineId, address, port }: TrueNasPlace,
  { settings }: Options,
): JobStarted =>
  withLogin(database, settings, null, (transaction) => {
    const problem = findStartProblem(transaction, { machineId, address });
    if (problem) return { ok: false, problem };
    return { ok: true, jobId: queueJob(transaction, 'look_at_truenas', machineId, { trueNas: { address, port } }) };
  });

/** Has the worker find out what a setup would change. Changes nothing. */
export function startSetupPreview(
  database: Database,
  { machineId, apiKey, address, port, username, fingerprint }: TrueNasPreviewStart,
  { settings }: Options,
): JobStarted {
  if (!settings.FLEET_SECRET_KEY) return { ok: false, problem: noSecretKeyProblem };
  return withLogin(database, settings, { temporaryKey: apiKey }, (transaction) => {
    const problem = findStartProblem(transaction, { machineId, address });
    if (problem) return { ok: false, problem };
    const trueNas: TrueNasJob = { address, port, username, fingerprint };
    return { ok: true, jobId: queueJob(transaction, 'look_at_truenas', machineId, { trueNas }) };
  });
}

const readLookJob = (database: Reader, jobId: string) => {
  const row = database
    .select()
    .from(job)
    .where(and(eq(job.id, jobId), eq(job.type, 'look_at_truenas')))
    .get();
  const trueNas = jobParametersSchema.safeParse(row?.parameters).data?.trueNas;
  return row && trueNas ? { row, trueNas } : null;
};

export function readTrueNasLook(
  database: Reader,
  jobId: string,
  settings: Pick<SecretSettings, 'FLEET_DATA_DIRECTORY'>,
): TrueNasLook {
  const found = readLookJob(database, jobId);
  if (!found) return { state: 'failed', problem: lookGoneProblem, temporaryKey: null };
  const { status } = found.row;
  const { plan, fingerprint, username, temporaryKey = null, keyName = null } = found.trueNas;
  if (status === 'queued' || status === 'running') return { state: 'looking' };
  const describeKey = () =>
    describeTemporaryKey(temporaryKey, { name: keyName, isCopyLeft: isLoginLeft(settings, found.row) });
  if (status === 'succeeded' && plan) return { state: 'plan', plan, temporaryKey: describeKey() };
  if (status === 'succeeded' && fingerprint) return { state: 'certificate', fingerprint };
  const step = database.select({ error: jobStep.error }).from(jobStep).where(eq(jobStep.jobId, jobId)).get();
  return {
    state: 'failed',
    problem: step?.error ?? 'Fleet could not check TrueNAS',
    // Without a user, only the certificate was read.
    temporaryKey: username ? describeKey() : null,
  };
}

/**
 * Starts the changes that the owner has just approved. Without any, the job only deletes the temporary key. The worker looks again first, and stops when they would be others.
 */
export function startTrueNasSetup(
  database: Database,
  { previewJobId, apiKey, withoutTailscale, replacedConnectionId }: TrueNasSetupStart,
  { actor, settings }: Options,
): JobStarted {
  if (!settings.FLEET_SECRET_KEY) return { ok: false, problem: noSecretKeyProblem };
  return withLogin(database, settings, { temporaryKey: apiKey }, (transaction) => {
    const found = readLookJob(transaction, previewJobId);
    const machineId = found?.row.machineId;
    if (!machineId || found.row.status !== 'succeeded') return { ok: false, problem: lookGoneProblem };
    const { plan: shown, address, port, username, fingerprint } = found.trueNas;
    if (!shown || !username || !fingerprint) return { ok: false, problem: lookGoneProblem };
    if (replacedConnectionId !== null && !listCandidates(shown).some(({ id }) => id === replacedConnectionId)) {
      return { ok: false, problem: lookGoneProblem };
    }
    const plan = decideConnection(shown, replacedConnectionId);
    const [firstProblem] = plan.problems;
    const problem =
      findStartProblem(transaction, { machineId, address }) ??
      firstProblem ??
      findUndecided(plan) ??
      (plan.tailscale.action === 'blocked' && !withoutTailscale ? plan.tailscale.problem : null);
    if (problem) return { ok: false, problem };
    recordJobEvent(transaction, trueNasSetupJob, { machineId, actor });
    const trueNas: TrueNasJob = { address, port, username, fingerprint, plan, withoutTailscale, replacedConnectionId };
    return { ok: true, jobId: queueJob(transaction, trueNasSetupJob, machineId, { trueNas }) };
  });
}
