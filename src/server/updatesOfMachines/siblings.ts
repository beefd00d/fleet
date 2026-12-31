import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { job, machine, updateState } from '../database/schema';
import { isHeldByWorker } from '../jobs/runningJobs';

// Machines with the same main role can stand in for each other, so they must not be away at the same time.

/** After this, a machine that never came back no longer keeps the others from a restart. */
const longestAwayMilliseconds = 86_400_000;

export const nameOf = (name: string | null) => name ?? 'Another machine';

/** The condition for the other machines with the same main role, or null for a machine without one. */
export function findSiblings(database: Reader, machineId: string) {
  const roleId = database
    .select({ roleId: machine.primaryRoleId })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get()?.roleId;
  return roleId ? and(eq(machine.primaryRoleId, roleId), ne(machine.id, machineId)) : null;
}

const isAutomatic = sql`json_extract(${job.parameters}, '$.restartUntil') is not null`;
const isUnderWay = sql`json_extract(${job.parameters}, '$.restart') is not null`;
/** One that only waits for its turn in the window has not touched the machine. */
export const hasRestarted = or(sql`not ${isAutomatic}`, isUnderWay);

/**
 * A machine with the same main role whose restart did not end well, or for `automatic` ones ended at all, and that no full check has seen
 * since. Whatever the job ended with, the restart can have been sent.
 */
export function findSiblingAway(
  database: Reader,
  machineId: string,
  now: Date,
  statuses: ('failed' | 'cancelled' | 'succeeded')[],
) {
  const isSibling = findSiblings(database, machineId);
  return (
    isSibling &&
    database
      .select({ name: machine.name })
      .from(job)
      .innerJoin(machine, eq(job.machineId, machine.id))
      .leftJoin(updateState, eq(updateState.machineId, machine.id))
      .where(
        and(
          eq(job.type, 'restart_machine'),
          inArray(job.status, statuses),
          isNotNull(job.startedAt),
          hasRestarted,
          gt(job.finishedAt, new Date(now.getTime() - longestAwayMilliseconds)),
          or(isNull(updateState.checkedAt), lt(updateState.checkedAt, job.finishedAt)),
          isSibling,
        ),
      )
      .orderBy(desc(job.finishedAt))
      .get()
  );
}

/** A machine with the same main role that has a job which can take it away, also one that waits for a place. */
export function findSiblingAtWork(database: Reader, machineId: string) {
  const isSibling = findSiblings(database, machineId);
  return (
    isSibling &&
    database
      .select({ name: machine.name })
      .from(job)
      .innerJoin(machine, eq(job.machineId, machine.id))
      .where(
        and(
          or(
            and(eq(job.type, 'restart_machine'), hasRestarted),
            inArray(job.type, ['install_updates', 'lock_down_machine', 'set_up_machine']),
          ),
          or(eq(job.status, 'queued'), isHeldByWorker(database)),
          isSibling,
        ),
      )
      .get()
  );
}
