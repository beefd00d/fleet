import { and, eq, inArray, ne, or } from 'drizzle-orm';
import { findSetupExclusion } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, role } from '../database/schema';
import { isHeldByWorker } from '../jobs/runningJobs';

/**
 * The machines that Fleet looks at on a schedule. Not one that the owner only wrote down, and not one that Fleet never logs in to, such as a
 * TrueNAS system or a router.
 */
export const listCheckedMachines = (database: Reader) =>
  database
    .select({
      id: machine.id,
      name: machine.name,
      isCentral: machine.isCentral,
      kind: machine.kind,
      roleCode: role.code,
    })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    // The installer sets up the central machine, so its level says nothing.
    .where(and(eq(machine.lifecycle, 'active'), or(eq(machine.isCentral, true), ne(machine.manageLevel, 'record'))))
    .all()
    .filter(({ kind, roleCode }) => findSetupExclusion(kind, roleCode) === null);

/** The machines on which a job works now, and those behind a home gateway on which one works, because it can restart. */
export function listBusyMachines(database: Reader): Set<string> {
  const atWork = database
    .select({ target: machine })
    .from(job)
    .innerJoin(machine, eq(job.machineId, machine.id))
    .where(isHeldByWorker(database))
    .all()
    .map(({ target }) => target);
  const homes = atWork.flatMap(({ hosting, isHomeGateway, locationId }) =>
    hosting === 'home' && isHomeGateway && locationId ? [locationId] : [],
  );
  const behind = homes.length
    ? database
        .select({ id: machine.id })
        .from(machine)
        .where(and(eq(machine.hosting, 'home'), inArray(machine.locationId, homes)))
        .all()
    : [];
  return new Set([...atWork, ...behind].map(({ id }) => id));
}
