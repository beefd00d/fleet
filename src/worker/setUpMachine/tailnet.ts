import { and, eq } from 'drizzle-orm';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { machineAddress } from '../../server/database/schema';
import { connectToTailscale, TailscaleError } from '../../server/integrations/tailscale';
import { readTailscaleClient, unreadableClientProblem } from '../../server/integrations/tailscaleAccess';
import { noTailscaleNote } from '../../server/jobs/setupPlan';
import { saveTailnetMembership } from '../../server/machines/tailnet';
import { fleetSshPort } from '../../shared';
import { runPlaybook, type PlaybookRun } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { openWayIn, proveAdminLogin, readFromMachine, type WayIn } from './login';
import { readVariables } from './variables';

const statusCommand = 'tailscale status --json --peers=false';
/** Long enough for the installation of Tailscale on a slow machine. */
const authKeyMinutes = 15;
const waitsBetweenLogins = [0, 5000, 15_000, 30_000];

const statusSchema = z.object({
  BackendState: z.string(),
  Self: z.object({ DNSName: z.string(), TailscaleIPs: z.array(z.union([z.ipv4(), z.ipv6()])).nullable() }),
});

/** Null when Tailscale is not installed or the machine is not on the tailnet. */
async function readTailnet(context: JobContext, wayIn: WayIn) {
  const { output } = await readFromMachine(context, wayIn, statusCommand);
  let answer: unknown;
  try {
    answer = JSON.parse(output);
  } catch {
    return null;
  }
  const status = statusSchema.safeParse(answer).data;
  if (status?.BackendState !== 'Running') return null;
  const { DNSName: name, TailscaleIPs: addresses } = status.Self;
  return { tailnetName: name.replace(/\.$/, '') || null, addresses: addresses ?? [] };
}

export const joinTailnet =
  (playbook?: PlaybookRun['playbook']): Step =>
  async (context) => {
    const { database, settings, job, log, protectSecret, signal } = context;
    const wayIn = openWayIn(context);
    let authKey = '';
    if (!(await readTailnet(context, wayIn))) {
      const saved = readTailscaleClient(settings);
      if (saved.state === 'missing') return skipped(noTailscaleNote);
      if (saved.state === 'unreadable') throw new StepFailure(unreadableClientProblem);
      protectSecret(saved.client.clientSecret);
      log('Asking Tailscale for a key that works once');
      try {
        const { FLEET_TAILSCALE_ADDRESS: address } = settings;
        const tailscale = await connectToTailscale({ address, client: saved.client, signal });
        authKey = await tailscale.createServerKey(authKeyMinutes);
      } catch (error) {
        if (!(error instanceof TailscaleError)) throw error;
        throw new StepFailure(`Fleet got no key for the machine. ${error.message}`);
      }
      protectSecret(authKey);
    }
    const variables = { ...readVariables(context, wayIn.access), fleet_tailscale_auth_key: authKey };
    await runPlaybook(context, { ...wayIn, tags: ['tailscale'], variables, ...(playbook && { playbook }) });

    const tailnet = await readTailnet(context, wayIn);
    const { machineId } = job;
    if (!tailnet || !machineId) throw new StepFailure('The machine is not on the tailnet after joining it');
    database.transaction((transaction) => saveTailnetMembership(transaction, machineId, tailnet));
    log(
      `On the tailnet as ${tailnet.tailnetName ?? 'a machine without a name'} with ${tailnet.addresses.join(' and ')}`,
    );
    return succeeded;
  };

/** The address at which the machine answers on the tailnet, if it has joined. */
export const findTailnetHost = ({ database, job }: Pick<JobContext, 'database' | 'job'>) =>
  database
    .select({ host: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, job.machineId ?? ''),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get()?.host;

export const verifyTailnet: Step = async (context) => {
  const host = findTailnetHost(context);
  if (!host) return skipped('The machine is not on the tailnet, so there is no login to test');
  await proveTailnetLogin(context, openWayIn(context), host);
  return succeeded;
};

/** A new login over the tailnet as the admin user, with sudo. */
export async function proveTailnetLogin(context: JobContext, wayIn: WayIn, host: string) {
  const { log, signal } = context;
  let problem: unknown;
  // The rest of the tailnet hears about a new machine a moment later. A refused login is never tried again.
  for (const pause of waitsBetweenLogins) {
    await wait(pause, undefined, { signal });
    try {
      await proveAdminLogin(context, wayIn, { host, port: fleetSshPort });
      return;
    } catch (error) {
      if (!(error instanceof StepFailure) || !error.message.includes('could not connect')) throw error;
      problem = error;
      log('The machine does not answer over Tailscale yet');
    }
  }
  throw problem;
}
