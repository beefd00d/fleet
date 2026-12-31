import { and, desc, eq, exists, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Cron } from 'croner';
import type { Database } from '../database/connection';
import { schedule, scheduleRun } from '../database/schema';
import { saveWhenPossible } from '../saveWhenPossible';

const millisecondsPerSecond = 1000;
const runRetentionMilliseconds = 90 * 86_400_000;

/** How often Fleet asks each Proxmox node for its guests and its storage. */
export const guestReadSeconds = 5 * 60;

/** How often Fleet reads the records of the domains that it manages. */
const domainReadSeconds = 15 * 60;

export type TaskKey = 'fleet_backup' | 'fleet_release_check' | 'specs_refresh' | 'proxmox_refresh' | 'domains_read';

/** Only the first values. After that the table counts, so a change to a schedule works at once. */
const firstSchedules: Record<TaskKey, { cronExpression: string } | { intervalSeconds: number }> = {
  fleet_backup: { cronExpression: '30 2 * * *' },
  fleet_release_check: { intervalSeconds: 86_400 },
  specs_refresh: { intervalSeconds: 86_400 },
  proxmox_refresh: { intervalSeconds: guestReadSeconds },
  domains_read: { intervalSeconds: domainReadSeconds },
};
const taskKeys = Object.keys(firstSchedules) as TaskKey[];

export function addMissingSchedules(database: Database) {
  const existing = new Set(
    database
      .select({ taskKey: schedule.taskKey })
      .from(schedule)
      .where(isNull(schedule.machineId))
      .all()
      .map(({ taskKey }) => taskKey),
  );
  for (const taskKey of taskKeys.filter((key) => !existing.has(key))) {
    database
      .insert(schedule)
      .values({ taskKey, ...firstSchedules[taskKey] })
      .run();
  }
}

export interface DueTask {
  taskKey: TaskKey;
  dueAt: Date;
}

/**
 * The tasks of Fleet itself that should have started by now. One that was missed several times is due once. Cron
 * expressions follow the timezone of the process (`TZ`), also when the clocks change.
 */
export function findDueTasks(database: Database, now = new Date()): DueTask[] {
  return database
    .select()
    .from(schedule)
    .where(and(isNull(schedule.machineId), eq(schedule.enabled, true), inArray(schedule.taskKey, taskKeys)))
    .all()
    .flatMap((row) => {
      const last = database
        .select({ startedAt: scheduleRun.startedAt })
        .from(scheduleRun)
        .where(and(eq(scheduleRun.taskKey, row.taskKey), isNull(scheduleRun.machineId)))
        .orderBy(desc(scheduleRun.startedAt))
        .limit(1)
        .get();
      const dueAt = findNextTime(row, last?.startedAt ?? row.createdAt);
      return dueAt && dueAt <= now ? [{ taskKey: row.taskKey as TaskKey, dueAt }] : [];
    });
}

function findNextTime(row: typeof schedule.$inferSelect, after: Date): Date | null {
  return row.cronExpression
    ? new Cron(row.cronExpression).nextRun(after)
    : new Date(after.getTime() + (row.intervalSeconds ?? 0) * millisecondsPerSecond);
}

/** Runs a task and saves how it went. A failure is not repeated before the next time that the task is due. */
export async function runScheduledTask(
  database: Database,
  { taskKey, dueAt }: DueTask,
  task: () => Promise<void>,
  signal: AbortSignal,
) {
  const startedAt = new Date();
  const { id } = database
    .insert(scheduleRun)
    .values({ taskKey, dueAt, startedAt, result: 'running' })
    .returning({ id: scheduleRun.id })
    .get();
  const finish = (result: 'succeeded' | 'failed') => {
    const finishedAt = new Date();
    const save = () => database.update(scheduleRun).set({ result, finishedAt }).where(eq(scheduleRun.id, id)).run();
    return saveWhenPossible(save, signal);
  };
  try {
    await task();
  } catch (error) {
    await finish('failed');
    throw error;
  }
  await finish('succeeded');
}

/** Only for the start of the worker: nothing can be running yet. */
export function failInterruptedRuns(database: Database) {
  database
    .update(scheduleRun)
    .set({ result: 'failed', finishedAt: new Date() })
    .where(eq(scheduleRun.result, 'running'))
    .run();
}

/** Keeps the last run of each task, however old: without it a task that is rarely due would be due at once. */
export function removeOldRuns(database: Database, now = Date.now()) {
  const newerRun = alias(scheduleRun, 'newer_run');
  const newerRuns = database
    .select({ id: newerRun.id })
    .from(newerRun)
    .where(
      and(
        eq(newerRun.taskKey, scheduleRun.taskKey),
        sql`${newerRun.machineId} is ${scheduleRun.machineId}`,
        gt(newerRun.startedAt, scheduleRun.startedAt),
      ),
    );
  database
    .delete(scheduleRun)
    .where(and(lt(scheduleRun.startedAt, new Date(now - runRetentionMilliseconds)), exists(newerRuns)))
    .run();
}

export const findLastRun = (database: Database, taskKey: TaskKey) =>
  database
    .select({ startedAt: scheduleRun.startedAt, result: scheduleRun.result })
    .from(scheduleRun)
    .where(eq(scheduleRun.taskKey, taskKey))
    .orderBy(desc(scheduleRun.startedAt))
    .limit(1)
    .get();
