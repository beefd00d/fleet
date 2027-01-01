import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../server/database/connection';
import { job as jobTable, machine } from '../../server/database/schema';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { readQueuedTemporaryKey } from '../../server/secrets/queuedLogins';
import { isActiveTrueNas, notTrueNasProblem, type TrueNasAccess } from '../../server/trueNas/trueNasAccess';
import type { TemporaryKeyState, TrueNasJob } from '../../shared';
import { StepFailure, type JobContext } from '../jobContext';
import { askFor, listKeys } from './planSetup';
import { reachTrueNas } from './reachTrueNas';
import { RefusedKeyError, secretPartOf, TrueNasError, type TrueNasClient } from './trueNasClient';

const fullAdminRole = 'FULL_ADMIN';
/** TrueNAS writes a set of names as `{"$set": [...]}`. */
const loginSchema = z.object({ privilege: z.object({ roles: z.object({ $set: z.array(z.string()) }) }) });

export type SetupContext = Pick<
  JobContext,
  'database' | 'settings' | 'job' | 'signal' | 'log' | 'protectSecret' | 'secrets'
>;

/** Reads it each time, because the steps before have changed it. */
export function readTrueNasJob(database: Database, jobId: string): TrueNasJob {
  const row = database.select({ parameters: jobTable.parameters }).from(jobTable).where(eq(jobTable.id, jobId)).get();
  const { trueNas } = jobParametersSchema.parse(row?.parameters);
  if (!trueNas) throw new StepFailure('This job does not say where TrueNAS is');
  return trueNas;
}

export const saveTrueNasJob = (database: Database, jobId: string, added: Partial<TrueNasJob>) =>
  database.transaction(
    (transaction) =>
      saveJobParameters(transaction, jobId, { trueNas: { ...readTrueNasJob(database, jobId), ...added } }),
    { behavior: 'immediate' },
  );

export function protectKey({ protectSecret }: Pick<SetupContext, 'protectSecret'>, key: string) {
  protectSecret(key);
  protectSecret(secretPartOf(key));
}

/** Also looks whether the machine is still a TrueNAS system. */
export function openTrueNasMachine({ database, job }: Pick<SetupContext, 'database' | 'job'>) {
  const machineId = job.machineId ?? '';
  const name = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name;
  if (!name || !isActiveTrueNas(database, machineId)) throw new StepFailure(notTrueNasProblem);
  const { address, port, fingerprint = '', replacedConnectionId = null, plan } = readTrueNasJob(database, job.id);
  const approvedConnectionId = plan?.pulse.action === 'update' ? plan.pulse.id : null;
  return { machineId, name, address, port, fingerprint, replacedConnectionId, approvedConnectionId };
}

export function openAccess(context: SetupContext): TrueNasAccess {
  const { database, settings, job } = context;
  const { address, port, username, fingerprint } = readTrueNasJob(database, job.id);
  const apiKey = readQueuedTemporaryKey(settings, job);
  if (!username || !fingerprint || !apiKey) {
    throw new StepFailure('Fleet no longer has the temporary key. Start again with a new check');
  }
  protectKey(context, apiKey);
  return { address, port, username, fingerprint, apiKey };
}

/** Every failure of TrueNAS as a sentence for the owner. */
export const toFailure = (error: unknown) => (error instanceof TrueNasError ? new StepFailure(error.message) : error);

const endStates: readonly (TemporaryKeyState | undefined)[] = ['deleting', 'deleted', 'dead'];

/** Logs in with the temporary key, and saves what that says about the key. */
export async function withTemporaryKey<Result>(
  context: SetupContext,
  work: (client: TrueNasClient, access: TrueNasAccess) => Promise<Result>,
  access = openAccess(context),
): Promise<Result> {
  const { database, settings, job, signal, secrets } = context;
  const { machineId } = openTrueNasMachine(context);
  const save = (temporaryKey: TemporaryKeyState) => {
    const { temporaryKey: before } = readTrueNasJob(database, job.id);
    if (before !== temporaryKey && !endStates.includes(before)) saveTrueNasJob(database, job.id, { temporaryKey });
  };
  try {
    return await reachTrueNas(database, { machineId, access, settings, signal, secrets }, (client) => {
      save('exists');
      return work(client, access);
    });
  } catch (error) {
    if (error instanceof RefusedKeyError) save('refused');
    throw toFailure(error);
  }
}

/** A key of TrueNAS begins with its number. */
export const idOfKey = (apiKey: string) => Number(apiKey.split('-')[0]);

/** Refuses a key that is not one of a full administrator, and saves its name for the owner. */
export async function checkTemporaryKey(
  { database, job }: SetupContext,
  client: TrueNasClient,
  { username, apiKey }: TrueNasAccess,
) {
  const { privilege } = await askFor(client, 'auth.me', loginSchema);
  if (!privilege.roles.$set.includes(fullAdminRole)) {
    throw new StepFailure(
      `This is not an administrator's key: the user ${username} does not have the role "Full Admin". Fleet has changed nothing. ` +
        'Create a temporary key for a user who has this role, and delete this one if you created it for the setup',
    );
  }
  const [key] = await listKeys(client, ['id', '=', idOfKey(apiKey)]);
  if (key?.username !== username) throw new StepFailure('TrueNAS does not list this key, so Fleet could not delete it');
  saveTrueNasJob(database, job.id, { keyName: key.name });
}
