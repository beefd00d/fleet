import { and, desc, eq, inArray, notInArray } from 'drizzle-orm';
import {
  hostOf,
  readHostKind,
  type AlertPause,
  type ChangeResult,
  type MonitorCheck,
  type MonitorSettings,
  type MonitorTry,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { job, jobStep, machine, monitor, monitorLocation, monitorResult, monitorResultHour } from '../database/schema';
import { recordEvent } from '../events/events';
import { queueJob } from '../jobs/changeJobs';
import { jobParametersSchema } from '../jobs/jobParameters';
import { listCheckedMachines } from '../machines/checkedMachines';
import { forgetMonitor } from './announcements';
import { findAddressProblem } from './targetAddress';

const hour = 3_600_000;
const goneProblem = 'This monitor no longer exists';

const change = <Value>(database: Database, work: (transaction: Transaction) => ChangeResult<Value>) =>
  database.transaction(work, { behavior: 'immediate' });

const recordMonitorEvent = (
  transaction: Transaction,
  { name, machineId }: { name: string; machineId: string | null },
  { action, actor }: { action: string; actor: string },
) =>
  recordEvent(transaction, {
    machineId,
    type: 'monitor_changed',
    message: `${action} the monitor ${name}`,
    actor,
  });

const findMonitor = (database: Reader, monitorId: string) =>
  database.select().from(monitor).where(eq(monitor.id, monitorId)).get();

/** An address that no check would ask. What a name leads to is only known when it is checked. */
function findTargetProblem({ type, target, reach }: Pick<MonitorCheck, 'type' | 'target' | 'reach'>): string | null {
  const host = type === 'http' ? hostOf(new URL(target)) : target;
  return readHostKind(host) === 'name' ? null : findAddressProblem(host, reach);
}

/** Not the central machine, which checks anyway. */
function findPlaceProblem(database: Reader, placeIds: readonly string[], kept: readonly string[] = []): string | null {
  const usable = new Set(listCheckedMachines(database).flatMap(({ id, isCentral }) => (isCentral ? [] : [id])));
  // One that was chosen before stays, also when Fleet does not check it now.
  kept.forEach((id) => usable.add(id));
  return placeIds.every((id) => usable.has(id)) ? null : 'Fleet cannot check from one of these machines any more';
}

/** What was known about a monitor belongs to what it checked before. */
const targetColumns = [
  'type',
  'target',
  'port',
  'addressFamily',
  'expect',
  'followRedirects',
  'verifyTls',
  'reach',
] as const;

/** Adds a monitor or changes one. The results of before stay, unless it checks something else now. */
export function saveMonitor(database: Database, settings: MonitorSettings, actor: string): ChangeResult {
  const { monitorId, placeIds, ...values } = settings;
  return change(database, (transaction) => {
    const before = monitorId === null ? undefined : findMonitor(transaction, monitorId);
    if (monitorId !== null && !before) return { ok: false, problem: goneProblem };
    const { machineId } = values;
    if (machineId && !transaction.select({ id: machine.id }).from(machine).where(eq(machine.id, machineId)).get()) {
      return { ok: false, problem: 'This machine no longer exists' };
    }
    const kept = before ? listPlaceIds(transaction, before.id) : [];
    const problem = findTargetProblem(values) ?? findPlaceProblem(transaction, placeIds, kept);
    if (problem) return { ok: false, problem };
    const id = before?.id ?? addMonitor(transaction, values);
    if (before) {
      transaction.update(monitor).set(values).where(eq(monitor.id, id)).run();
      const isOther =
        targetColumns.some((column) => before[column] !== values[column]) ||
        before.expectedStatus?.join() !== values.expectedStatus.join();
      if (isOther || before.machineId !== machineId) forgetMonitor(transaction, id);
      if (isOther) {
        transaction.delete(monitorResult).where(eq(monitorResult.monitorId, id)).run();
        transaction.delete(monitorResultHour).where(eq(monitorResultHour.monitorId, id)).run();
      }
    }
    const isOwn = eq(monitorLocation.monitorId, id);
    transaction
      .delete(monitorLocation)
      .where(and(isOwn, notInArray(monitorLocation.machineId, placeIds)))
      .run();
    const added = placeIds.filter((place) => !kept.includes(place));
    if (added.length > 0) {
      transaction
        .insert(monitorLocation)
        .values(added.map((place) => ({ monitorId: id, machineId: place })))
        .run();
    }
    recordMonitorEvent(transaction, values, { action: before ? 'Changed' : 'Added', actor });
    return { ok: true };
  });
}

const addMonitor = (transaction: Transaction, values: Omit<MonitorSettings, 'monitorId' | 'placeIds'>): string =>
  transaction.insert(monitor).values(values).returning({ id: monitor.id }).get().id;

export const listPlaceIds = (database: Reader, monitorId: string): string[] =>
  database
    .select({ machineId: monitorLocation.machineId })
    .from(monitorLocation)
    .where(eq(monitorLocation.monitorId, monitorId))
    .all()
    .map(({ machineId }) => machineId);

export function deleteMonitor(database: Database, monitorId: string, actor: string): ChangeResult {
  return change(database, (transaction) => {
    const target = findMonitor(transaction, monitorId);
    if (!target) return { ok: false, problem: goneProblem };
    // Before its incidents go with it.
    forgetMonitor(transaction, monitorId);
    transaction.delete(monitor).where(eq(monitor.id, monitorId)).run();
    recordMonitorEvent(transaction, target, { action: 'Deleted', actor });
    return { ok: true };
  });
}

export function switchMonitor(
  database: Database,
  { monitorId, enabled }: { monitorId: string; enabled: boolean },
  actor: string,
): ChangeResult {
  return change(database, (transaction) => {
    const target = findMonitor(transaction, monitorId);
    if (!target) return { ok: false, problem: goneProblem };
    transaction.update(monitor).set({ enabled }).where(eq(monitor.id, monitorId)).run();
    if (!enabled) forgetMonitor(transaction, monitorId);
    recordMonitorEvent(transaction, target, { action: enabled ? 'Turned on' : 'Turned off', actor });
    return { ok: true };
  });
}

/** For one monitor, or for all of a machine. The checks go on. */
export function pauseAlerts(
  database: Database,
  { monitorId, machineId, hours }: AlertPause,
  actor: string,
  now = new Date(),
): ChangeResult {
  return change(database, (transaction) => {
    const targets = transaction
      .select()
      .from(monitor)
      .where(monitorId === null ? eq(monitor.machineId, machineId ?? '') : eq(monitor.id, monitorId))
      .all();
    if (targets.length === 0)
      return { ok: false, problem: monitorId === null ? 'This machine has no monitors' : goneProblem };
    const pausedUntil = hours === null ? null : new Date(now.getTime() + hours * hour);
    const ids = targets.map(({ id }) => id);
    transaction.update(monitor).set({ pausedUntil }).where(inArray(monitor.id, ids)).run();
    const action = hours === null ? 'Turned the alerts on again for' : `Paused the alerts for ${hours} hours for`;
    targets.forEach((target) => recordMonitorEvent(transaction, target, { action, actor }));
    return { ok: true };
  });
}

/** Checks once from each place, in the worker. Nothing of it is saved as a monitor. */
export function startMonitorTry(database: Database, check: MonitorCheck): ChangeResult<{ jobId: string }> {
  return change<{ jobId: string }>(database, (transaction) => {
    const problem = findTargetProblem(check) ?? findPlaceProblem(transaction, check.placeIds);
    if (problem) return { ok: false, problem };
    return { ok: true, jobId: queueJob(transaction, 'try_monitor', null, { monitorTry: { check, results: null } }) };
  });
}

/** Null when there is no such job. */
export function readMonitorTry(database: Reader, jobId: string): MonitorTry | null {
  const row = database
    .select({ status: job.status, parameters: job.parameters, error: jobStep.error })
    .from(job)
    .innerJoin(jobStep, eq(jobStep.jobId, job.id))
    .where(and(eq(job.id, jobId), eq(job.type, 'try_monitor')))
    .orderBy(desc(jobStep.order))
    .get();
  if (!row) return null;
  const isFinished = row.status !== 'queued' && row.status !== 'running';
  const results = jobParametersSchema.safeParse(row.parameters).data?.monitorTry?.results ?? [];
  const problem = isFinished && results.length === 0 ? (row.error ?? 'This did not work') : null;
  return { isFinished, problem, results };
}
