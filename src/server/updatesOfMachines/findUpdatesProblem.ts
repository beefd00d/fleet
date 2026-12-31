import { and, eq, inArray, ne } from 'drizzle-orm';
import { findSetupExclusion, isProxmoxNode, isServer } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, role } from '../database/schema';
import { canLogInAlone, type AccessSettings } from '../ssh/access';

/** Why Fleet changes nothing about the updates of a machine, or null. Asked again when the job starts. */
export function findUpdatesProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const found = database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();
  if (!found) return 'This machine no longer exists';
  const { target, mainRoleCode } = found;
  if (target.isCentral) return 'Fleet runs on this machine and never changes it. Run the commands on it yourself';
  if (isProxmoxNode(mainRoleCode)) {
    return 'Fleet only shows the updates of a Proxmox node. Install them with the command of Proxmox';
  }
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  if (!isServer(target.kind)) return 'Fleet installs no updates on this kind of machine';
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (target.manageLevel !== 'manage') return 'Fleet only watches this machine, and changes nothing on it';
  if (!canLogInAlone(database, machineId, settings.FLEET_ADMIN_USER)) {
    return 'Fleet has no login that works on this machine. Run its setup again from Jobs';
  }
  return null;
}

/** Two machines that can stand in for each other must not be away at the same time. */
export function findRestartProblem(database: Reader, machineId: string): string | null {
  const roleOf = (id: string) =>
    database.select({ roleId: machine.primaryRoleId }).from(machine).where(eq(machine.id, id)).get()?.roleId ?? null;
  const roleId = roleOf(machineId);
  if (roleId === null) return null;
  const other = database
    .select({ name: machine.name })
    .from(job)
    .innerJoin(machine, eq(job.machineId, machine.id))
    .where(
      and(
        eq(job.type, 'restart_machine'),
        inArray(job.status, ['queued', 'running']),
        eq(machine.primaryRoleId, roleId),
        ne(machine.id, machineId),
      ),
    )
    .get();
  return other
    ? `${other.name ?? 'Another machine'} has the same main role and is restarting. Wait until it is back`
    : null;
}
