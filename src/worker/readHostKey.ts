import { eq } from 'drizzle-orm';
import { job as jobTable } from '../server/database/schema';
import { jobParametersSchema } from '../server/jobs/jobParameters';
import { readAccess, saveAccess, setAccessStatus } from '../server/ssh/access';
import { fingerprintOf } from '../server/ssh/fingerprint';
import { StepFailure, succeeded, type JobContext, type Step } from './jobContext';
import { runCommand } from './runCommand';
import { commandEnvironment, waitForPort } from './ssh';

/** In the order in which Fleet prefers them. */
const keyTypes = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
const scanSeconds = 15;
const scanMilliseconds = 60_000;

/** The way in that the job is about. */
export function readJobAccess({ database, job }: JobContext) {
  const parameters = jobParametersSchema.safeParse(job.parameters);
  const access = parameters.success ? readAccess(database, parameters.data.accessId) : undefined;
  if (!access) throw new StepFailure('The login for this job is no longer known. Start a new setup');
  return access;
}

/** Asks the SSH server for its key without a login, and saves it for the owner to confirm. */
export const readHostKey: Step = async (context) => {
  const { database, job, log, signal } = context;
  const access = readJobAccess(context);
  const { host, port, hostKey: before } = access;
  await waitForPort(context, access);
  const { output } = await runCommand('ssh-keyscan', ['-T', String(scanSeconds), '-p', String(port), host], {
    environment: commandEnvironment(context),
    signal,
    timeoutMilliseconds: scanMilliseconds,
  });
  // Each line is the address, the type and the key.
  const found = output
    .split('\n')
    .map((line) => /^[^#\s]\S* (\S+ [A-Za-z0-9+/=]+)$/.exec(line)?.[1])
    .filter((key) => key !== undefined);
  const hostKey = keyTypes.map((type) => found.find((key) => key.startsWith(`${type} `))).find(Boolean);
  if (!hostKey) throw new StepFailure(`Port ${port} of ${host} answers, but not like an SSH server`);
  log(`The fingerprint is ${fingerprintOf(hostKey)}`);
  if (before && before !== hostKey) {
    log(`It was ${fingerprintOf(before)} before. Fleet does not log in until you accept the new one`);
    // The row keeps the old key, so that the change is not forgotten.
    const parameters = { ...jobParametersSchema.parse(job.parameters), changedHostKey: hostKey };
    database.transaction((transaction) => {
      transaction.update(jobTable).set({ parameters }).where(eq(jobTable.id, job.id)).run();
      setAccessStatus(transaction, access.id, 'host_key_changed');
    });
    return succeeded;
  }
  saveAccess(database, access, {
    method: access.method,
    status: access.status,
    hostKey,
  });
  return succeeded;
};
