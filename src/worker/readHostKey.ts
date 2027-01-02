import { jobParametersSchema } from '../server/jobs/jobParameters';
import { readAccess, saveReadHostKey, type Access } from '../server/ssh/access';
import { fingerprintOf } from '../server/ssh/fingerprint';
import { readKeyThroughGateway } from './home/readKeyThroughGateway';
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
  const access = parameters.data?.accessId ? readAccess(database, parameters.data.accessId) : undefined;
  if (!access) throw new StepFailure('The login for this job is no longer available. Start a new setup');
  return access;
}

/** The keys that the SSH server has, asked directly. */
export async function scanHostKeys(
  context: Pick<JobContext, 'directory' | 'signal'>,
  { host, port }: Pick<Access, 'host' | 'port'>,
): Promise<string | undefined> {
  const { output } = await runCommand('ssh-keyscan', ['-T', String(scanSeconds), '-p', String(port), host], {
    environment: commandEnvironment(context),
    signal: context.signal,
    timeoutMilliseconds: scanMilliseconds,
  });
  // Each line is the address, the type and the key.
  const found = output
    .split('\n')
    .map((line) => /^[^#\s]\S* (\S+ [A-Za-z0-9+/=]+)$/.exec(line)?.[1])
    .filter((key) => key !== undefined);
  return keyTypes.map((type) => found.find((key) => key.startsWith(`${type} `))).find(Boolean);
}

/** Asks the SSH server for its key without a login, and saves it for the owner to confirm. */
export const readHostKey: Step = async (context) => {
  const { database, job, log } = context;
  const access = readJobAccess(context);
  const { host, port, route } = access;
  await waitForPort(context, access);
  const hostKey = await (route.kind === 'gateway' ? readKeyThroughGateway : scanHostKeys)(context, access);
  if (!hostKey) throw new StepFailure(`Port ${port} of ${host} responds, but not like an SSH server`);
  log(`The fingerprint is ${fingerprintOf(hostKey)}`);
  const before = database.transaction((transaction) =>
    saveReadHostKey(transaction, { jobId: job.id, access, hostKey }),
  );
  if (before) log(`The known fingerprint is ${before}. Fleet does not log in until you accept the new one`);
  return succeeded;
};
