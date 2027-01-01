import { and, asc, eq } from 'drizzle-orm';
import {
  fleetSshPort,
  isProxmoxNode,
  jobStepKeys,
  jobStepTitles,
  publicWebRoles,
  type JobStepKey,
  type SetupJobType,
  type SetupPlan,
} from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress, machineRole, role } from '../database/schema';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readMainRoleCode } from '../machines/mainRole';
import { findNamesSkip } from '../dns/machineNames';
import { findDokploySkip } from '../dokploy/findDokploySkip';
import { findLogsSkip } from '../logServers/findLogsSkip';
import type { PorkbunSettings } from '../integrations/porkbunAccess';
import { readPulseAccess, type PulseSettings } from '../integrations/pulseAccess';
import { readTailscaleClient, type TailscaleSettings } from '../integrations/tailscaleAccess';
import { isOnTailnet } from '../machines/tailnet';
import type { WorkerSettings } from '../settings';

type SetupStepKey = JobStepKey<SetupJobType>;

/** Which job sets up a machine with this main role. */
export const setupJobTypeOf = (mainRoleCode: string | null): SetupJobType =>
  isProxmoxNode(mainRoleCode) ? 'set_up_proxmox_node' : 'set_up_machine';

export type PlanSettings = PorkbunSettings &
  TailscaleSettings &
  PulseSettings &
  Pick<WorkerSettings, 'FLEET_ADMIN_USER'>;

/** Gives the reason to skip a step, or null. */
type SkipRule = (database: Reader, settings: PlanSettings, machineId: string) => string | null;

export const noTailscaleNote =
  'Tailscale is not set up, so the machine does not join the tailnet. Enter its client in Settings > Integrations';

/** Not whether the machine is on the tailnet already, because the job may find that out only after the owner read the plan. */
const findTailnetSkip: SkipRule = (_, settings) =>
  readTailscaleClient(settings).state === 'missing' ? noTailscaleNote : null;

const skipRules: Partial<Record<SetupStepKey, SkipRule>> = {
  dns: findNamesSkip,
  tailscale: findTailnetSkip,
  verify_tailnet: (...input) =>
    findTailnetSkip(...input) && 'Tailscale is not set up, so Fleet does not log in over the tailnet',
  proxmox_ssh: (...input) =>
    findTailnetSkip(...input) && 'Tailscale is not set up, so passwords stay on. They may be the only way in',
  proxmox_firewall: (...input) =>
    findTailnetSkip(...input) &&
    'Tailscale is not set up, so no port of the node is closed. The panel and SSH may be the only way in',
  pulse: (database, settings, machineId) =>
    readPulseAccess(settings).state === 'missing'
      ? 'Pulse is not connected to Fleet yet. See Settings > Integrations'
      : isOnTailnet(database, machineId)
        ? null
        : findTailnetSkip(database, settings, machineId) &&
          'Tailscale is not set up, and Pulse can only be reached over the tailnet',
  logs: findLogsSkip,
  dokploy: findDokploySkip,
  lockdown: (database, settings, machineId) =>
    findMachine(database, machineId)?.hosting === 'home'
      ? 'Off for a machine at home. The router already blocks the internet, and SSH at home is a way back in. You can close it later on the page of the machine'
      : findTailnetSkip(database, settings, machineId) &&
        'Tailscale is not set up, so public SSH stays open. It is the only way in',
};

/** Why a step is skipped, or null. The plan that the owner reads and the job both ask this. */
export const findStepSkip = (key: SetupStepKey, ...input: Parameters<SkipRule>): string | null =>
  skipRules[key]?.(...input) ?? null;

const findMachine = (database: Reader, machineId: string) =>
  database.select().from(machine).where(eq(machine.id, machineId)).get();

/** What the setup will do to a machine, or null when there is no such machine. Changes nothing. */
export function readSetupPlan(database: Reader, machineId: string, settings: PlanSettings): SetupPlan | null {
  const target = findMachine(database, machineId);
  if (!target) return null;
  const { FLEET_BASE_DOMAIN: baseDomain = '', FLEET_ADMIN_USER: user = 'your user' } = settings;
  const roleCodes = [
    ...database
      .select({ code: role.code })
      .from(role)
      .where(eq(role.id, target.primaryRoleId ?? ''))
      .all(),
    ...database
      .select({ code: role.code })
      .from(machineRole)
      .innerJoin(role, eq(machineRole.roleId, role.id))
      .where(eq(machineRole.machineId, machineId))
      .all(),
  ].map(({ code }) => code);
  const publicAddresses = database
    .select()
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'public'),
        eq(machineAddress.isPrimary, true),
        eq(machineAddress.status, 'active'),
      ),
    )
    .orderBy(asc(machineAddress.family))
    .all()
    .map(({ address }) => address);

  const { hosting, identifier } = target;
  const type = setupJobTypeOf(readMainRoleCode(database, machineId));
  const isNode = type === 'set_up_proxmox_node';
  const name = target.name ?? 'the machine';
  const isHome = hosting === 'home';
  const homeNetwork = findNetworkForRoles(database, machineId).network ?? 'that Fleet finds on the machine';
  const hasPublicWeb = !isHome && roleCodes.some((code) => publicWebRoles.includes(code));

  const effects: Record<SetupStepKey, string> = {
    preflight: isNode
      ? 'Logs in, checks that this is Proxmox VE 9, and reads the hardware, the addresses, the storage and the guests. Adds only its own SSH key.'
      : 'Logs in, checks that nothing runs there and that the system is supported, and reads the hardware and the addresses. Adds only its own SSH key. Through Tailscale SSH it adds none, and only saves the host keys of a machine without an SSH server.',
    dns:
      `Points ${name}.${baseDomain} at ${publicAddresses.join(' and ') || 'the public address that Fleet finds on the machine, if it has one'}` +
      `${identifier ? `, and ${identifier}.${baseDomain} at that name` : ''}. A name that exists with another value is not overwritten.`,
    base: `Sets the hostname to ${name} and the clock to UTC, updates every package, restarts if that is needed, and turns on automatic security updates.`,
    users: `Creates ${user} with your SSH keys and sudo without a password. Over SSH, root and passwords are then refused.`,
    tailscale: isNode
      ? 'Installs Tailscale and adds the node to your tailnet. Tailscale SSH stays off, because Proxmox needs its own SSH server on port 22.'
      : 'Installs Tailscale, adds the machine to your tailnet and turns on Tailscale SSH.',
    verify_tailnet: `Opens a new connection over Tailscale as ${user} and tries sudo.`,
    firewall: `Closes every port to the internet except SSH${hasPublicWeb ? ', 80 and 443' : ''}. ${isHome ? `SSH from the home network ${homeNetwork} also stays open when public SSH is closed. ` : ''}Undoes itself if Fleet loses contact.`,
    docker: 'Installs Docker from its own package source.',
    pulse: isNode
      ? 'Adds the node to Pulse, which reads it and its guests through the account that can only look. Installs nothing.'
      : 'Installs the agent that reports load, memory, disks, traffic and containers to Pulse. It takes no commands. It is in the group of Docker, which could do as much as root.',
    logs: 'Installs the agent that sends the log of the machine to the log servers.',
    dokploy: `Registers the machine in Dokploy at its Tailscale address and prepares it for apps: gives ${user} the SSH key of Dokploy, which can then do everything there, and starts Docker Swarm and Traefik.`,
    facts: isNode
      ? 'Installs fleet-audit and saves the hardware, the system, the addresses, the storage and the guests in the inventory.'
      : 'Installs fleet-audit and saves the hardware, the system and the addresses in the inventory.',
    proxmox_clock:
      'Sets the timezone of the node to UTC and makes sure that time sync is on. Guests keep their own clocks.',
    proxmox_repositories:
      'Turns off the package sources that need a subscription and turns on the one without. Updates nothing. A node with a subscription stays as it is.',
    proxmox_users:
      `Installs sudo, creates ${user} with your SSH keys and sudo without a password, gives root the same keys, and ` +
      `opens port ${fleetSshPort} for SSH too. Port 22 stays.`,
    proxmox_ssh:
      'Tries the keys first, then refuses passwords over SSH. Root still gets in with a key. Undoes itself if Fleet cannot log in. The panel keeps its password.',
    proxmox_firewall:
      "Turns on Proxmox's own firewall and closes every port of the node except to your tailnet and to guests on its private " +
      'bridges, over IPv4 and IPv6. ' +
      (isHome
        ? `SSH from the home network ${homeNetwork} stays open, and the panel to the network of the node. `
        : '') +
      'Rules that you made yourself stay. The traffic of guests stays as it is. Undoes itself if Fleet loses contact. From then on ' +
      'you open the panel over Tailscale, at the name of the node on your tailnet and port 8006.',
    proxmox_api: 'Creates an account in Proxmox that can only look, with an API token that Fleet keeps locked away.',
    lockdown:
      `Closes SSH to the internet${target.lifecycle === 'active' ? '' : ' and restarts the machine once'}. ` +
      'Opens it again by itself if Fleet cannot log in over Tailscale. From then on you log in over Tailscale.',
    finalize: 'Marks the machine as active.',
  };

  const steps = jobStepKeys[type].map((key) => ({
    key,
    title: jobStepTitles[key],
    effect: effects[key],
    skipped: findStepSkip(key, database, settings, machineId),
  }));
  return {
    steps,
    warning: isNode
      ? 'The setup changes the package sources, SSH and the firewall of the node. It does not update Proxmox, restart the node or touch a guest.'
      : 'The setup changes the firewall, SSH, the packages and Docker, and restarts the machine. Whatever runs there now can stop working.',
    permanent: [
      ...(isNode ? [] : ['Updated packages do not go back to their old versions.']),
      'What Fleet installs and changes stays on the machine. To start over, reinstall the system.',
      ...(steps.some(({ key, skipped }) => key === 'lockdown' && !skipped)
        ? ['After public SSH is closed, only Tailscale and the console of the provider let you in.']
        : []),
      ...(steps.some(({ key, skipped }) => key === 'proxmox_firewall' && !skipped)
        ? [
            isHome
              ? 'After the ports of the node are closed, only Tailscale, the home network and the screen of the node let you in.'
              : 'After the ports of the node are closed, only Tailscale and the console of the provider let you in.',
          ]
        : []),
    ],
  };
}
