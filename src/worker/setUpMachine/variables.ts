import { asc, eq } from 'drizzle-orm';
import { location, machine, machineRole, role } from '../../server/database/schema';
import { findNetworkForRoles } from '../../server/machines/homeNetwork';
import { readWantedUpdates, timerTimezone } from '../../server/updatesOfMachines/automaticUpdates';
import { isTailscaleSsh, type Access } from '../../server/ssh/access';
import { readFleetPublicKeys } from '../../server/ssh/fleetKeys';
import { isProxmoxNode, serverTag } from '../../shared';
import type { Variables } from '../ansible';
import { StepFailure, type JobContext } from '../jobContext';

/**
 * What the roles are told about the machine. Without secrets. `confirmedHomeNetwork` is for the job in which the owner has
 * just confirmed it.
 */
export function readVariables(
  { database, settings, job }: JobContext,
  access: Access,
  confirmedHomeNetwork: string | null = null,
): Variables {
  const target = database
    .select({ id: machine.id, name: machine.name, hosting: machine.hosting, role: role.code, location: location.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(location, eq(machine.locationId, location.id))
    .where(eq(machine.id, job.machineId ?? ''))
    .get();
  const fleetKey = readFleetPublicKeys(database)?.ed25519;
  if (!target?.name || !target.role || !fleetKey) throw new StepFailure('The machine no longer has a name or role');
  const home =
    target.hosting === 'home' && confirmedHomeNetwork === null ? findNetworkForRoles(database, target.id) : null;
  // The firewall of a Proxmox node then stays off, and its role says why.
  if (home?.problem && !isProxmoxNode(target.role)) throw new StepFailure(home.problem);
  const additionalRoles = database
    .select({ code: role.code })
    .from(machineRole)
    .innerJoin(role, eq(machineRole.roleId, role.id))
    .where(eq(machineRole.machineId, target.id))
    .orderBy(asc(role.code))
    .all();
  const updates = readWantedUpdates(database, target.id);
  return {
    fleet_name: target.name,
    fleet_base_domain: settings.FLEET_BASE_DOMAIN ?? '',
    // The roles use it only for the time of the updates.
    fleet_timezone: timerTimezone,
    fleet_roles: [target.role, ...additionalRoles.map(({ code }) => code)],
    fleet_location: target.location ?? '',
    fleet_hosting: target.hosting,
    fleet_home_network: confirmedHomeNetwork ?? home?.network ?? '',
    fleet_admin_user: settings.FLEET_ADMIN_USER ?? '',
    fleet_admin_ssh_keys: settings.FLEET_ADMIN_SSH_KEYS,
    fleet_setup_ssh_keys: [fleetKey],
    fleet_tailscale_tags: [serverTag],
    fleet_automatic_updates: updates.isOn,
    fleet_automatic_updates_time: updates.time ?? '',
    fleet_sshd_keeps_first_user: isTailscaleSsh(database, access),
  };
}
