import { and, eq, notInArray } from 'drizzle-orm';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { Transaction } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { createAuthKey } from '../../server/integrations/tailscale';
import { describeError } from '../../server/log';
import { describeAddress } from '../../server/machines/addressScope';
import { fleetSshPort } from '../../server/ssh/access';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { openWayIn, proveAdminLogin, readFromMachine, type WayIn } from './login';
import { readVariables, serverTag } from './variables';

const statusCommand = 'tailscale status --json --peers=false';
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
  return { name: status.Self.DNSName.split('.')[0] ?? null, addresses: status.Self.TailscaleIPs ?? [] };
}

export const joinTailnet: Step = async (context) => {
  const { database, settings, job, log, protectSecret, signal } = context;
  const wayIn = openWayIn(context);
  let authKey = '';
  if (!(await readTailnet(context, wayIn))) {
    const { FLEET_TAILSCALE_CLIENT_ID: clientId, FLEET_TAILSCALE_CLIENT_SECRET: clientSecret } = settings;
    if (!clientId || !clientSecret) {
      return skipped('Tailscale is not connected to Fleet yet, so the machine did not join the tailnet');
    }
    protectSecret(clientSecret);
    log('Asking Tailscale for a key that works once');
    try {
      authKey = await createAuthKey({ clientId, clientSecret }, serverTag, signal);
    } catch (error) {
      throw new StepFailure(`Fleet got no key for the machine from Tailscale. ${describeError(error)}`);
    }
    protectSecret(authKey);
  }
  const variables = { ...readVariables(context), fleet_tailscale_auth_key: authKey };
  await runPlaybook(context, { ...wayIn, tags: ['tailscale'], variables });

  const tailnet = await readTailnet(context, wayIn);
  const { machineId } = job;
  if (!tailnet || !machineId) throw new StepFailure('The machine is not on the tailnet after joining it');
  database.transaction((transaction) => {
    transaction.update(machine).set({ tailnetName: tailnet.name }).where(eq(machine.id, machineId)).run();
    saveTailnetAddresses(transaction, machineId, tailnet.addresses);
  });
  log(`On the tailnet as ${tailnet.name} with ${tailnet.addresses.join(' and ')}`);
  return succeeded;
};

/** The addresses that the machine has now. It has other ones after it was installed again. */
function saveTailnetAddresses(transaction: Transaction, machineId: string, found: string[]) {
  const addresses = found.map(describeAddress);
  const ofMachine = and(eq(machineAddress.machineId, machineId), eq(machineAddress.scope, 'tailnet'));
  transaction
    .update(machineAddress)
    .set({ status: 'missing', isPrimary: false })
    .where(
      and(
        ofMachine,
        notInArray(
          machineAddress.address,
          addresses.map(({ address }) => address),
        ),
      ),
    )
    .run();
  const seenAt = new Date();
  const isSeen = { status: 'active', isPrimary: true, lastSeenAt: seenAt } as const;
  for (const { address, family } of addresses) {
    transaction
      .insert(machineAddress)
      .values({ machineId, address, family, scope: 'tailnet', source: 'detected', firstSeenAt: seenAt, ...isSeen })
      .onConflictDoUpdate({ target: [machineAddress.machineId, machineAddress.address], set: isSeen })
      .run();
  }
}

export const verifyTailnet: Step = async (context) => {
  const { database, job } = context;
  const address = database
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
    .get();
  if (!address) return skipped('The machine is not on the tailnet, so there is no login to test');
  await proveTailnetLogin(context, openWayIn(context), address.host);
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
