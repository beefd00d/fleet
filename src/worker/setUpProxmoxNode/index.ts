import { and, eq, isNotNull } from 'drizzle-orm';
import { machine, machineAddress } from '../../server/database/schema';
import { describeAddress } from '../../server/machines/addressScope';
import { listAccess, setAccessStatus } from '../../server/ssh/access';
import { defaultSshPort, fleetSshPort, proxmoxPanelPort, type JobStepKey } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { sendLogs } from '../logServers/sendLogs';
import { connectToPulse } from '../pulse/installPulseAgent';
import { defineSetup, finishSetup, publishNames } from '../setUpMachine';
import { detectMachine } from '../setUpMachine/detectMachine';
import { logInFirst, openWayIn, proveAdminLogin } from '../setUpMachine/login';
import { findTailnetHost, joinTailnet, verifyTailnet } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';
import { saveFinding } from '../saveFinding';
import { probePort } from '../ssh';
import { createApiToken } from './apiToken';
import { checkNode } from './checkNode';

const playbook = 'proxmox.yml';

/** Runs roles of `proxmox.yml` over the best way in that is known. */
const runsRole =
  (...tags: string[]): Step =>
  async (context) => {
    const wayIn = openWayIn(context);
    const variables = readVariables(context, wayIn.access);
    const { skipNote } = await runPlaybook(context, { ...wayIn, tags, variables, playbook });
    return skipNote ? skipped(skipNote) : succeeded;
  };

const isOverTailnet = (host: string) => describeAddress(host).scope === 'tailnet';

/** For what closes a way in: only over the one that stays open. The role checks the same on the node. */
const overTailnet =
  (step: Step): Step =>
  async (context) => {
    const host = findTailnetHost(context);
    if (!host) return skipped('The node is not on the tailnet, so the other ways in stay open');
    // Again, because after a change that was undone the best way in can be another one.
    await proveAdminLogin(context, openWayIn(context), { host, port: fleetSshPort });
    return step(context);
  };

const closeToInternet: Step = async (context) => {
  // The first one again: after a failure here the owner may have turned passwords on in the console to get in, and a job
  // that continues does not repeat the step before.
  const result = await runsRole('proxmox_ssh', 'proxmox_firewall')(context);
  if (result.status === 'succeeded') await proveClosed(context);
  return result;
};

/** Looks from here, because the node cannot see itself from the internet. */
async function proveClosed(context: JobContext) {
  const { database, job, log, signal } = context;
  const machineId = job.machineId ?? '';
  const ownAddresses = database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'public'),
        // Fleet's containers have no IPv6, so no answer there would prove nothing.
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.status, 'active'),
        // One that was never seen on the node can be in use by a guest, which Fleet leaves open.
        isNotNull(machineAddress.lastSeenAt),
      ),
    )
    .all()
    .map(({ address }) => address);
  // The provider may translate the address of the first login, so that the node does not know it.
  const isHome = database.select().from(machine).where(eq(machine.id, machineId)).get()?.hosting === 'home';
  const loginAddresses = listAccess(database, machineId)
    .map(({ host }) => describeAddress(host))
    // At home it is the one of the router, which can pass a port on to another machine.
    .filter(({ family, scope }) => family === 'ipv4' && scope === 'public' && !isHome)
    .map(({ address }) => address);
  for (const address of new Set([...ownAddresses, ...loginAddresses])) {
    for (const port of [defaultSshPort, fleetSshPort, proxmoxPanelPort]) {
      if ((await probePort(address, port, signal)) === 'open') {
        throw new StepFailure(
          `The firewall is on, but port ${port} of ${address} still answers. Look at Firewall in the panel of the node`,
        );
      }
      log(`Port ${port} of ${address} does not answer from here any more`);
    }
  }
  const staysOpen = (host: string) => isOverTailnet(host) || (isHome && describeAddress(host).scope === 'private');
  await saveFinding(context, (transaction) => {
    for (const { id, host, status } of listAccess(transaction, machineId)) {
      if (status === 'working' && !staysOpen(host)) setAccessStatus(transaction, id, 'unreachable');
    }
  });
}

const work: Record<JobStepKey<'set_up_proxmox_node'>, Step> = {
  preflight: async (context) => {
    const wayIn = await logInFirst(context);
    await checkNode(context, wayIn);
    // Already here, because the names in DNS and the look from outside need the public addresses.
    await detectMachine(context, wayIn);
    return succeeded;
  },
  proxmox_repositories: runsRole('proxmox_repositories'),
  proxmox_clock: runsRole('proxmox_clock'),
  proxmox_users: runsRole('proxmox_users'),
  tailscale: joinTailnet(playbook),
  verify_tailnet: verifyTailnet,
  proxmox_ssh: overTailnet(runsRole('proxmox_ssh')),
  proxmox_firewall: overTailnet(closeToInternet),
  proxmox_api: createApiToken,
  dns: publishNames,
  pulse: connectToPulse,
  logs: sendLogs,
  facts: async (context) => {
    const result = await runsRole('audit')(context);
    await detectMachine(context, openWayIn(context));
    return result;
  },
  finalize: finishSetup,
};

export const setUpProxmoxNode = defineSetup(work);
