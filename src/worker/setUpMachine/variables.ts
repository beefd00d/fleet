import { asc, eq } from 'drizzle-orm';
import { location, machine, machineRole, role } from '../../server/database/schema';
import { findHomeNetwork, unknownHomeNetworkProblem } from '../../server/machines/homeNetwork';
import { isTailscaleSsh, type Access } from '../../server/ssh/access';
import { readFleetPublicKeys } from '../../server/ssh/fleetKeys';
import { readLockdownState } from '../../server/ssh/lockdownState';
import { serverTag } from '../../shared';
import type { Variables } from '../ansible';
import { StepFailure, type JobContext } from '../jobContext';

/** What the roles are told about the machine. Without secrets. */
export function readVariables({ database, settings, job }: JobContext, access: Access): Variables {
  const target = database
    .select({ id: machine.id, name: machine.name, hosting: machine.hosting, role: role.code, location: location.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(location, eq(machine.locationId, location.id))
    .where(eq(machine.id, job.machineId ?? ''))
    .get();
  const fleetKey = readFleetPublicKeys(database)?.ed25519;
  if (!target?.name || !target.role || !fleetKey) throw new StepFailure('The machine has no name or role any more');
  const homeNetwork = findHomeNetwork(database, target.id)?.network;
  // The firewall role removes the rule for a home network that it is not told. While SSH is open to everyone that changes nothing.
  if (target.hosting === 'home' && !homeNetwork && readLockdownState(database, target.id)?.isLockedDown !== false) {
    throw new StepFailure(unknownHomeNetworkProblem);
  }
  const additionalRoles = database
    .select({ code: role.code })
    .from(machineRole)
    .innerJoin(role, eq(machineRole.roleId, role.id))
    .where(eq(machineRole.machineId, target.id))
    .orderBy(asc(role.code))
    .all();
  return {
    fleet_name: target.name,
    fleet_base_domain: settings.FLEET_BASE_DOMAIN ?? '',
    fleet_timezone: settings.FLEET_TIMEZONE,
    fleet_roles: [target.role, ...additionalRoles.map(({ code }) => code)],
    fleet_location: target.location ?? '',
    fleet_hosting: target.hosting,
    fleet_home_network: homeNetwork ?? '',
    fleet_admin_user: settings.FLEET_ADMIN_USER ?? '',
    fleet_admin_ssh_keys: settings.FLEET_ADMIN_SSH_KEYS,
    fleet_setup_ssh_keys: [fleetKey],
    fleet_tailscale_tags: [serverTag],
    fleet_sshd_keeps_first_user: isTailscaleSsh(database, access),
  };
}
