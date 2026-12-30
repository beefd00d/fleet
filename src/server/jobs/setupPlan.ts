import { and, asc, eq } from 'drizzle-orm';
import {
  jobStepKeys,
  jobStepTitles,
  type HostingKind,
  type JobStepKey,
  type SetupPlan,
  type SetupPlanStep,
} from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress, machineRole, role } from '../database/schema';

type SetupStepKey = JobStepKey<'set_up_machine'>;

/** The outside services that a step needs. A step whose service is missing is skipped and does not fail the job. */
export interface ConnectedServices {
  dns: boolean;
  pulse: boolean;
  logs: boolean;
  dokploy: boolean;
}

interface PlanInput {
  services: ConnectedServices;
  baseDomain: string | undefined;
  adminUser: string | undefined;
}

// The only roles whose machines may answer the internet on the web ports.
const publicWebRoles: readonly string[] = ['app', 'prx'];

const missingService = (service: string) =>
  `${service} is not connected to Fleet yet. The step can be run later, and the rest of the setup does not need it.`;

/** What the setup will do to a machine, or null when there is no such machine. Changes nothing. */
export function readSetupPlan(
  database: Reader,
  machineId: string,
  { services, baseDomain, adminUser }: PlanInput,
): SetupPlan | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return null;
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
    .select({ address: machineAddress.address })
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
  const name = target.name ?? 'the machine';
  const user = adminUser ?? 'your user';
  const isHome = hosting === 'home';
  const hasPublicWeb = !isHome && roleCodes.some((code) => publicWebRoles.includes(code));

  const effects: Record<SetupStepKey, string> = {
    preflight: 'Logs in, reads the system and the hardware, and stops when the system is not supported.',
    dns: baseDomain
      ? `Points ${name}.${baseDomain} at ${publicAddresses.join(' and ') || 'its public address'}` +
        `${identifier ? `, and ${identifier}.${baseDomain} at that name` : ''}. A name that exists with another value is not overwritten.`
      : 'Creates the names of the machine.',
    base: `Sets the hostname to ${name}, updates every package, restarts if that is needed, and turns on automatic security updates.`,
    users: `Creates ${user} with your SSH keys and sudo without a password. Over SSH, root and passwords are then refused.`,
    tailscale: 'Installs Tailscale, adds the machine to your tailnet and turns on Tailscale SSH.',
    verify_tailnet: `Opens a new connection over Tailscale as ${user} and tries sudo. Nothing is closed before this has worked.`,
    firewall: `Closes every port to the internet except SSH${hasPublicWeb ? ', 80 and 443' : ''}. Undoes itself if Fleet loses contact.`,
    docker: 'Installs Docker from its own package source.',
    pulse: 'Installs the agent that reports load, memory and disks to Pulse.',
    logs: 'Installs vlagent, which sends the log of the machine to both log servers.',
    dokploy: 'Adds the key of Dokploy, registers the machine there and prepares it for apps.',
    facts: 'Saves the hardware and the system in the inventory.',
    lockdown:
      'Closes SSH to the internet and restarts the machine once. From then on you log in over Tailscale. ' +
      'Undoes itself if Fleet cannot log in again.',
    finalize: 'Checks everything once more and marks the machine as active.',
  };

  const skipped: Partial<Record<SetupStepKey, string | null>> = {
    dns: findDnsSkip({ hosting, baseDomain, hasPublicAddress: publicAddresses.length > 0, isConnected: services.dns }),
    pulse: services.pulse ? null : missingService('Pulse'),
    logs: services.logs ? null : missingService('A log server'),
    dokploy: services.dokploy ? null : missingService('Dokploy'),
    lockdown: isHome
      ? 'Off for a machine at home. The router already blocks the internet, and SSH at home is a way back in.'
      : null,
  };

  const steps = jobStepKeys.set_up_machine.map((key): SetupPlanStep => ({
    key,
    title: jobStepTitles[key],
    effect: effects[key],
    skipped: skipped[key] ?? null,
  }));
  return {
    steps,
    permanent: [
      'Updated packages do not go back to their old versions.',
      'What Fleet installs and changes stays on the machine. To start over, reinstall the system.',
      ...(isHome ? [] : ['After public SSH is closed, only Tailscale and the console of the provider let you in.']),
    ],
  };
}

interface DnsConditions {
  hosting: HostingKind;
  baseDomain: string | undefined;
  hasPublicAddress: boolean;
  isConnected: boolean;
}

function findDnsSkip({ hosting, baseDomain, hasPublicAddress, isConnected }: DnsConditions): string | null {
  if (hosting === 'home') return 'Off for a machine at home, because a public name would show your home address.';
  if (!isConnected) return missingService('Porkbun');
  if (!baseDomain) return 'Fleet does not know your domain.';
  return hasPublicAddress ? null : 'Fleet knows no public address of this machine.';
}
