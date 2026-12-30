import { openDatabase, type Database } from '../../src/server/database/connection';
import { fleetKey } from '../../src/server/database/schema';
import { claimJob, type Job } from '../../src/server/jobs/claimJob';
import { jobParametersSchema, saveJobParameters } from '../../src/server/jobs/jobParameters';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { readAccess, recordRefusedLogin, saveAccess, setAccessStatus } from '../../src/server/ssh/access';
import { jobStepKeys } from '../../src/shared';
import { StepFailure, succeeded, type Step } from '../../src/worker/jobContext';
import { runJob } from '../../src/worker/runJob';

export const examplePublicKeys = {
  ed25519: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFleet fleet',
  rsa4096: 'ssh-rsa AAAAB3NzaC1yc2EFleet fleet',
};

/** The worker makes them at its first start, and no machine can be set up before that. */
export function addFleetKeys(database: Database) {
  database
    .insert(fleetKey)
    .values([
      { type: 'ed25519', fingerprint: 'SHA256:first', publicKey: examplePublicKeys.ed25519 },
      { type: 'rsa4096', fingerprint: 'SHA256:second', publicKey: examplePublicKeys.rsa4096 },
    ])
    .run();
}

/** Stands in for the worker for one job, with steps that reach no machine. */
export async function work(dataDirectory: string, steps: Record<string, Step>) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    const job = claimJob(database, Object.keys(jobStepKeys));
    if (!job) throw new Error('There is no job in the queue');
    await runJob(job, {
      database,
      settings: parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory }),
      definitions: { [job.type]: { steps } },
      stopping: new AbortController().signal,
    });
  } finally {
    database.$client.close();
  }
}

export const done: Step = () => Promise.resolve(succeeded);

export const exampleHostKey = 'ssh-ed25519 AAAAexample';
export const otherHostKey = 'ssh-ed25519 AAAAanother';

/** The machine answers with this host key. What is saved is the same as in `src/worker/readHostKey.ts`. */
export const showHostKey =
  (hostKey = exampleHostKey): Step =>
  ({ database, job }) => {
    const access = findAccess(database, job);
    if (access.hostKey && access.hostKey !== hostKey) {
      database.transaction((transaction) => saveJobParameters(transaction, job.id, { changedHostKey: hostKey }));
      setAccessStatus(database, access.id, 'host_key_changed');
    } else {
      saveAccess(database, access, { method: access.method, status: access.status, hostKey });
    }
    return Promise.resolve(succeeded);
  };

export const refusePassword: Step = ({ database, job }) => {
  recordRefusedLogin(database, findAccess(database, job));
  throw new StepFailure('The machine refused the password', 'password_refused');
};

function findAccess(database: Database, { parameters }: Job) {
  const access = readAccess(database, jobParametersSchema.parse(parameters).accessId ?? '');
  if (!access) throw new Error('There is no way in');
  return access;
}
