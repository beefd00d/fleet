import { jobParametersSchema } from '../server/jobs/jobParameters';
import { readAccess, saveAccess } from '../server/ssh/access';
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
  const { database, log, signal } = context;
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
  if (before && before !== hostKey) log(`The fingerprint was ${fingerprintOf(before)} before. Now it is another one`);
  log(`The fingerprint is ${fingerprintOf(hostKey)}`);
  saveAccess(database, access, {
    method: access.method,
    status: hostKey === before ? access.status : 'untested',
    hostKey,
  });
  return succeeded;
};
