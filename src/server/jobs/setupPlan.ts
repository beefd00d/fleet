import { and, asc, eq } from 'drizzle-orm';
import { jobStepKeys, jobStepTitles, type JobStepKey, type SetupPlan } from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress, machineRole, role } from '../database/schema';
import { findNamesSkip } from '../dns/machineNames';
import type { PorkbunSettings } from '../integrations/porkbunAccess';
import { findTailscaleClient } from '../integrations/tailscale';
import type { WorkerSettings } from '../settings';

type SetupStepKey = JobStepKey<'set_up_machine'>;

export type PlanSettings = PorkbunSettings &
  Pick<WorkerSettings, 'FLEET_ADMIN_USER' | 'FLEET_TAILSCALE_CLIENT_ID' | 'FLEET_TAILSCALE_CLIENT_SECRET'>;

/** Gives the reason to skip a step, or null. */
type SkipRule = (database: Reader, settings: PlanSettings, machineId: string) => string | null;

export const noTailscaleNote = 'Tailscale is not connected to Fleet yet, so the machine does not join the tailnet';

const findTailnetSkip: SkipRule = (database, settings, machineId) =>
  findTailscaleClient(settings) || isOnTailnet(database, machineId) ? null : noTailscaleNote;

const skipRules: Partial<Record<SetupStepKey, SkipRule>> = {
  dns: findNamesSkip,
  tailscale: findTailnetSkip,
  verify_tailnet: (...input) =>
    findTailnetSkip(...input) && 'The machine is not on the tailnet, so there is no login to test',
  pulse: () => 'Pulse is not connected to Fleet yet',
  logs: () => 'There are no log servers yet',
  dokploy: () => 'Dokploy is not connected to Fleet yet',
  lockdown: (database, settings, machineId) =>
    findMachine(database, machineId)?.hosting === 'home'
      ? 'Off for a machine at home. The router already blocks the internet, and SSH at home is a way back in. You can close it later on the page of the machine'
      : findTailnetSkip(database, settings, machineId) &&
        'The machine is not on the tailnet, so public SSH stays open. It is the only way in',
};

/** Why a step is skipped, or null. The plan that the owner reads and the job both ask this. */
export const findStepSkip = (key: SetupStepKey, ...input: Parameters<SkipRule>): string | null =>
  skipRules[key]?.(...input) ?? null;

const findMachine = (database: Reader, machineId: string) =>
  database.select().from(machine).where(eq(machine.id, machineId)).get();

const isOnTailnet = (database: Reader, machineId: string) =>
  listActiveAddresses(database, machineId).some(({ scope }) => scope === 'tailnet');

const listActiveAddresses = (database: Reader, machineId: string) =>
  database
    .select()
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.status, 'active')))
    .orderBy(asc(machineAddress.family))
    .all();

// The only roles whose machines may answer the internet on the web ports: `firewall_is_web` in `bootstrap/`.
const publicWebRoles: readonly string[] = ['app', 'prx'];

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
  const publicAddresses = listActiveAddresses(database, machineId)
    .filter(({ scope, isPrimary }) => scope === 'public' && isPrimary)
    .map(({ address }) => address);

  const { hosting, identifier } = target;
  const name = target.name ?? 'the machine';
  const isHome = hosting === 'home';
  const hasPublicWeb = !isHome && roleCodes.some((code) => publicWebRoles.includes(code));

  const effects: Record<SetupStepKey, string> = {
    preflight:
      'Logs in, checks that nothing runs there and that the system is supported, and reads the hardware and the addresses. Adds only its own SSH key.',
    dns:
      `Points ${name}.${baseDomain} at ${publicAddresses.join(' and ') || 'the public address that Fleet finds on the machine, if it has one'}` +
      `${identifier ? `, and ${identifier}.${baseDomain} at that name` : ''}. A name that exists with another value is not overwritten.`,
    base: `Sets the hostname to ${name}, updates every package, restarts if that is needed, and turns on automatic security updates.`,
    users: `Creates ${user} with your SSH keys and sudo without a password. Over SSH, root and passwords are then refused.`,
    tailscale: 'Installs Tailscale, adds the machine to your tailnet and turns on Tailscale SSH.',
    verify_tailnet: `Opens a new connection over Tailscale as ${user} and tries sudo.`,
    firewall: `Closes every port to the internet except SSH${hasPublicWeb ? ', 80 and 443' : ''}. Undoes itself if Fleet loses contact.`,
    docker: 'Installs Docker from its own package source.',
    pulse: 'Installs the agent that reports load, memory and disks to Pulse.',
    logs: 'Installs the agent that sends the log of the machine to the log servers.',
    dokploy: 'Registers the machine in Dokploy and prepares it for apps.',
    facts: 'Installs fleet-audit and saves the hardware, the system and the addresses in the inventory.',
    lockdown:
      `Closes SSH to the internet${target.lifecycle === 'active' ? '' : ' and restarts the machine once'}. ` +
      'Opens it again by itself if Fleet cannot log in over Tailscale. From then on you log in over Tailscale.',
    finalize: 'Marks the machine as active.',
  };

  const steps = jobStepKeys.set_up_machine.map((key) => ({
    key,
    title: jobStepTitles[key],
    effect: effects[key],
    skipped: findStepSkip(key, database, settings, machineId),
  }));
  return {
    steps,
    permanent: [
      'Updated packages do not go back to their old versions.',
      'What Fleet installs and changes stays on the machine. To start over, reinstall the system.',
      ...(steps.some(({ key, skipped }) => key === 'lockdown' && !skipped)
        ? ['After public SSH is closed, only Tailscale and the console of the provider let you in.']
        : []),
    ],
  };
}
