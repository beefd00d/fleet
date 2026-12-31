import { and, eq, isNotNull, ne, or } from 'drizzle-orm';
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

/** The machines on which a job works now. */
export const listBusyMachines = (database: Reader): Set<string | null> =>
  new Set(
    database
      .select({ machineId: job.machineId })
      .from(job)
      .where(and(isHeldByWorker(database), isNotNull(job.machineId)))
      .all()
      .map(({ machineId }) => machineId),
  );
