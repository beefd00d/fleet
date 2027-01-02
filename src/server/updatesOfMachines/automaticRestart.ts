import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { checkDefinitions, type CheckArea, type CheckKey } from '../../shared';
import { describeFindings, listOpenFindings } from '../checks/openFindings';
import type { Reader } from '../database/connection';
import { job, machine, scheduleRun, taskRequest, updateState } from '../database/schema';
import { isHeldByWorker } from '../jobs/runningJobs';
import { readMonitoring } from '../machines/monitoring';
import { readSchedule } from '../schedules/schedules';
import { isHomeGatewayOf } from '../home/homeGateway';
import type { AccessSettings } from '../ssh/access';
import { findUpdatesProblem } from './findUpdatesProblem';
import { findSiblingAtWork, findSiblingAway, findSiblings, nameOf } from './siblings';
import { findMachineOfRun } from './updateRun';

/** With a problem here the machine might not be reachable after a restart. */
const areasOfTheWayIn: readonly CheckArea[] = ['ssh', 'firewall', 'tailscale'];
/** Only a warning, but the way in goes over it. */
const alwaysNeeded: readonly CheckKey[] = ['tailscale_connected'];

/** Why Fleet must not restart the machine in this window at all, or null. */
export function findRestartRefusal(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const problem = findUpdatesProblem(database, machineId, settings);
  if (problem) return problem;
  if (!readSchedule(database, 'restart_window', machineId).enabled) return 'The restart window was turned off';
  const state = database.select().from(updateState).where(eq(updateState.machineId, machineId)).get();
  if (!state || state.restartNeeded === null) return 'The machine does not report whether it needs a restart';
  if (!state.restartNeeded) return 'It does not need a restart';
  const lastCheck = database
    .select({ result: scheduleRun.result })
    .from(scheduleRun)
    .where(and(eq(scheduleRun.taskKey, 'full_check'), eq(scheduleRun.machineId, machineId)))
    .orderBy(desc(scheduleRun.dueAt))
    .limit(1)
    .get();
  if (lastCheck?.result === 'failed')
    return 'The last full check failed, so it is unknown whether the machine would come back';
  const risks = listOpenFindings(database, machineId).filter(
    ({ key, severity }) =>
      alwaysNeeded.includes(key) || (severity === 'critical' && areasOfTheWayIn.includes(checkDefinitions[key].area)),
  );
  return risks.length > 0
    ? `It might not be reachable after a restart. These checks found a problem: ${describeFindings(risks)}`
    : null;
}

/** Whether a full check of the machine was asked for or runs. */
export const isCheckAhead = (database: Reader, machineId: string): boolean =>
  Boolean(
    database
      .select({ id: taskRequest.id })
      .from(taskRequest)
      .where(and(eq(taskRequest.taskKey, 'full_check'), eq(taskRequest.machineId, machineId)))
      .get() ??
    database
      .select({ id: scheduleRun.id })
      .from(scheduleRun)
      .where(
        and(
          eq(scheduleRun.taskKey, 'full_check'),
          eq(scheduleRun.machineId, machineId),
          isNull(scheduleRun.finishedAt),
        ),
      )
      .get(),
  );

/** What the restart waits for inside the window, or null. Ask in the step that saves that the restart begins. */
export function findRestartWait(database: Reader, machineId: string, now: Date): string | null {
  if (isCheckAhead(database, machineId)) return 'Waiting for a full check of this machine';
  const atWork = findSiblingAtWork(database, machineId);
  if (atWork)
    return `Waiting for ${nameOf(atWork.name)}, which has the same main role and a job that can make it unavailable`;
  const away = findSiblingAway(database, machineId, now, ['failed', 'cancelled', 'succeeded']);
  if (away) return `Waiting for a full check of ${nameOf(away.name)} after its restart. It has the same main role`;
  const isSibling = findSiblings(database, machineId);
  const siblings = isSibling
    ? database.select({ id: machine.id, name: machine.name }).from(machine).where(isSibling).all()
    : [];
  const updated = findMachineOfRun(database);
  if (updated === machineId) return 'Waiting until Fleet has finished updating and monitoring this machine';
  const updatedSibling = siblings.find(({ id }) => id === updated);
  if (updatedSibling)
    return `Waiting until Fleet has finished updating and monitoring ${nameOf(updatedSibling.name)}, which has the same main role`;
  const behind = updated && isHomeGatewayOf(database, machineId, updated);
  if (behind)
    return 'Waiting until Fleet has finished updating and monitoring a machine that it reaches through this one';
  const down = siblings.find(({ id }) => readMonitoring(database, { machineId: id }).get(id)?.isDown);
  return down ? `Waiting for ${nameOf(down.name)}, which has the same main role and is down` : null;
}

/** Whether a restart of the machine waits or runs already. */
export const hasRestartAhead = (database: Reader, machineId: string): boolean =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.machineId, machineId),
          eq(job.type, 'restart_machine'),
          or(eq(job.status, 'queued'), isHeldByWorker(database)),
        ),
      )
      .get(),
  );
