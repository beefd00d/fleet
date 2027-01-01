import { and, desc, eq, exists, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  fleetTaskKeys,
  machineTaskKeys,
  isMachineTask,
  oldestAcceptable,
  taskDefinitions,
  type MachineTaskKey,
  type RunTimings,
  type ScheduleTarget,
  type TaskKey,
  type Timing,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { integrationState, machine, schedule, scheduleRun, taskRequest } from '../database/schema';
import { describeError, writeLog } from '../log';
import { listTrueNasSeenFromOutside } from '../checks/judgedMachines';
import { readTaskMachines } from '../machines/checkedMachines';
import { saveWhenPossible } from '../saveWhenPossible';
import { getTimezone, readTimezoneHistory, type TimezoneHistory } from '../timezone';
import { findDueRun, findEndOfRepetition, findLongestPause, findNextRun, spreadOf } from './timing';

const millisecondsPerSecond = 1000;
const runRetentionMilliseconds = 90 * 86_400_000;

export type Schedule = typeof schedule.$inferSelect;

/** The default rows. A row that exists stays, because the owner can have changed it. */
export function addMissingSchedules(database: Database) {
  const existing = new Set(listDefaults(database).map(({ taskKey }) => taskKey));
  for (const taskKey of [...fleetTaskKeys, ...machineTaskKeys].filter((key) => !existing.has(key))) {
    database
      .insert(schedule)
      .values({ taskKey, ...taskDefinitions[taskKey].first })
      .run();
  }
}

const listDefaults = (database: Reader) => database.select().from(schedule).where(isNull(schedule.machineId)).all();

export interface DueTask {
  taskKey: TaskKey;
  /** Null for a task of Fleet itself. */
  machineId?: string | null;
  dueAt: Date;
  /** It did not wait before this, also when `dueAt` is earlier. */
  waitsFrom?: Date;
}

/** One place where a task runs: in Fleet itself, or on one machine. */
export interface Target {
  taskKey: TaskKey;
  machineId: string | null;
}

export const isTarget = (
  table: typeof schedule | typeof scheduleRun | typeof taskRequest,
  { taskKey, machineId }: Target,
) => and(eq(table.taskKey, taskKey), machineId === null ? isNull(table.machineId) : eq(table.machineId, machineId));

/**
 * The tasks that should have started by now: those of Fleet, and then those of the machines, the one that waits the longest first. One that was missed several times is due once. The own
 * row of a machine wins over the default. Read from the tables each time, so that a change of the owner works at once. `noteClosed` gets
 * those that are due and wait for their window.
 */
export const findDueTasks = (database: Database, now = new Date(), noteClosed?: (due: DueTask) => void): DueTask[] =>
  // One view of the database, or a timezone that is saved meanwhile would count without the moment of its change.
  database.transaction(() => judgeTasks(database, now, noteClosed));

function judgeTasks(database: Database, now: Date, noteClosed?: (due: DueTask) => void): DueTask[] {
  const rows = database.select().from(schedule).all();
  const requests = database.select().from(taskRequest).all();
  const timezoneHistory = readTimezoneHistory(database);
  const machinesOf = readTaskMachines(database);
  const fleetTargets = fleetTaskKeys.map((taskKey) => ({ taskKey, machineId: null }));
  const machineTargets = machineTaskKeys
    .filter((key) => !taskDefinitions[key].isKeptByMachine)
    .flatMap((taskKey) => machinesOf(taskKey).map(({ id }) => ({ taskKey, machineId: id })));
  const outsideTargets = listTrueNasSeenFromOutside(database).map(({ id }) => ({
    taskKey: 'full_check' as const,
    machineId: id,
  }));
  const findDue = (target: Target): DueTask[] => {
    const matches = (row: { taskKey: string; machineId: string | null }) =>
      row.taskKey === target.taskKey && row.machineId === target.machineId;
    const lastPoll = findLastPoll(database, target.taskKey);
    if (lastPoll === 'off') return [];
    const request = requests.find(matches);
    if (request) return [{ ...target, dueAt: request.requestedAt }];
    const row =
      rows.find(matches) ?? rows.find(({ taskKey, machineId }) => taskKey === target.taskKey && machineId === null);
    if (!row?.enabled) return [];
    const spread = target.machineId === null ? null : spreadOf(target.taskKey, target.machineId);
    try {
      const lastStart = taskDefinitions[target.taskKey].integration
        ? lastPoll
        : findLastRun(database, target.taskKey, target.machineId)?.startedAt;
      // The clock was set back. A poll must not wait until it is that late again.
      if (lastPoll && lastPoll > now) return [{ ...target, dueAt: now }];
      const after = countFrom({ ...row, taskKey: target.taskKey }, lastStart ?? null, timezoneHistory);
      // Nobody knows since when a machine without a run could have had one.
      const waitsFrom = lastStart ? latestOf(row.updatedAt, timezoneHistory.changedAt) : now;
      const dueAt = findDueRun(row, after, now, spread);
      if (dueAt) return [{ ...target, dueAt, waitsFrom }];
      // With a cron expression a run that missed its window is given up.
      const closed = noteClosed && !row.cronExpression && row.windowStart !== null && findNextRun(row, after, spread);
      if (closed && closed <= now) noteClosed({ ...target, dueAt: closed, waitsFrom });
      return [];
    } catch (error) {
      reportBrokenSchedule(row, error);
      return [];
    }
  };
  return [
    ...fleetTargets.flatMap(findDue),
    ...[...machineTargets, ...outsideTargets]
      .flatMap(findDue)
      .sort((first, second) => first.dueAt.getTime() - second.dueAt.getTime()),
  ];
}

const reportedSchedules = new Set<string>();

/** Once for each version of the row. A schedule that cannot be read must stop no other task. */
function reportBrokenSchedule({ id, taskKey, updatedAt }: Schedule, error: unknown) {
  const version = `${id} ${updatedAt.getTime()}`;
  if (reportedSchedules.has(version)) return;
  reportedSchedules.add(version);
  writeLog('error', 'A schedule cannot be used', { task: taskKey, error: describeError(error) });
}

/**
 * The next run is the first one after this moment. A schedule with a time of day counts from its last change, so switching it on catches nothing up.
 * After a change, half of the shortest pause of the task must have passed since the last run: a daily summary that is moved from 08:00 to 09:00
 * comes no second time on that day, and one that is moved to 06:00 comes on the next.
 * A machine that goes back to the default gets the change of the default, so a run that it missed since then starts at once.
 * After a change of the timezone, the same time of day comes up to 26 hours earlier or later. `findEndOfRepetition` keeps it from running twice, and one that
 * the change has put into the past starts at once.
 */
export function countFrom(
  row: Pick<Schedule, 'updatedAt' | 'createdAt'> & Timing & { taskKey: TaskKey },
  lastStart: Date | null,
  { timezoneAt }: TimezoneHistory,
): Date {
  const { taskKey, cronExpression, windowStart, updatedAt, createdAt } = row;
  const from = lastStart ?? createdAt;
  const { minimumSeconds } = taskDefinitions[taskKey];
  const afterChange =
    cronExpression && updatedAt > from
      ? latestOf(updatedAt, lastStart && halfwayAfter(lastStart, minimumSeconds * millisecondsPerSecond))
      : from;
  // An interval without a window is the same in every timezone, and that of Fleet itself counts from the last run.
  const followsTimezone = cronExpression !== null || (windowStart !== null && isMachineTask(taskKey));
  if (!lastStart || !followsTimezone) return afterChange;
  const before = timezoneAt(lastStart);
  return before === getTimezone() ? afterChange : latestOf(afterChange, findEndOfRepetition(row, lastStart, before));
}

const halfwayAfter = (start: Date, pause: number) => new Date(start.getTime() + pause / 2);

const latestOf = (moment: Date, other: Date | null) => (other && other > moment ? other : moment);

/** Null for a task that is no poll, and for a service that was never asked. */
function findLastPoll(database: Reader, taskKey: TaskKey): Date | 'off' | null {
  const { integration } = taskDefinitions[taskKey];
  if (!integration) return null;
  const state = database.select().from(integrationState).where(eq(integrationState.integration, integration)).get();
  return state?.enabled === false ? 'off' : (state?.lastAttemptAt ?? null);
}

/**
 * Asks for a run as soon as possible, whatever the schedule says: for **Run now** and **Check now**, after a job, and when a machine
 * is back. Asking twice before it starts gives one run. A service that is switched off in `integration_state` is still not asked.
 */
export function requestTask(
  database: Pick<Transaction, 'insert'>,
  { actor, ...target }: { taskKey: MachineTaskKey; machineId: string; actor: string } | (Target & { actor: string }),
) {
  database
    .insert(taskRequest)
    .values({ ...target, actor, requestedAt: new Date() })
    .onConflictDoNothing()
    .run();
}

export interface TaskSkip {
  /** Why it did not do its work this time, for the owner. */
  skipped: string;
}
/** Nothing when the task did its work. */
export type TaskOutcome = TaskSkip | void;

/** A task that changes something on the machine is never repeated by itself. */
const onlyLooks = (taskKey: TaskKey) => taskKey === 'full_check' || taskKey === 'quick_check';

const present = (timings: RunTimings) => (Object.keys(timings).length > 0 ? timings : null);

/**
 * Runs a task and saves how it went. A failure is not repeated before the next time that the task is due. `timings` is saved at the start
 * and at the end, so the task can add to it.
 */
export async function runScheduledTask(
  database: Database,
  { taskKey, machineId = null, dueAt }: DueTask,
  task: () => Promise<TaskOutcome>,
  signal: AbortSignal,
  timings: RunTimings = {},
) {
  const target = { taskKey, machineId };
  const startedAt = new Date();
  const { integration } = taskDefinitions[taskKey];
  const start = (save: (transaction: Transaction) => string) =>
    database.transaction(
      (transaction) => {
        // Before the run, so that a request that comes while it runs starts another one.
        transaction.delete(taskRequest).where(isTarget(taskRequest, target)).run();
        return save(transaction);
      },
      { behavior: 'immediate' },
    );

  if (integration) {
    start((transaction) => {
      transaction
        .insert(integrationState)
        .values({ integration, lastAttemptAt: startedAt })
        .onConflictDoUpdate({ target: integrationState.integration, set: { lastAttemptAt: startedAt } })
        .run();
      return integration;
    });
    const finish = (values: Partial<typeof integrationState.$inferInsert>) =>
      saveWhenPossible(
        () => database.update(integrationState).set(values).where(eq(integrationState.integration, integration)).run(),
        signal,
      );
    try {
      const outcome = await task();
      await finish(outcome ? { problem: outcome.skipped } : { lastSuccessAt: startedAt, problem: null });
      return outcome;
    } catch (error) {
      await finish({ problem: describeError(error) });
      throw error;
    }
  }

  const id = start(
    (transaction) =>
      transaction
        .insert(scheduleRun)
        .values({ ...target, dueAt, startedAt, result: 'running', timings: present(timings) })
        .returning({ id: scheduleRun.id })
        .get().id,
  );
  const finish = (values: Pick<typeof scheduleRun.$inferInsert, 'result' | 'skipReason'>) => {
    const finishedAt = new Date();
    const save = () =>
      database
        .update(scheduleRun)
        .set({ ...values, finishedAt, timings: present(timings) })
        .where(eq(scheduleRun.id, id))
        .run();
    return saveWhenPossible(save, signal);
  };
  let outcome: TaskOutcome;
  try {
    outcome = await task();
  } catch (error) {
    if (signal.aborted) timings.isCutOff = true;
    await finish({ result: 'failed' });
    // Fleet was stopped or updated in the middle, and somebody can be waiting for the result.
    if (signal.aborted && machineId && onlyLooks(taskKey)) {
      requestTask(database, { taskKey, machineId, actor: 'fleet' });
    }
    throw error;
  }
  await finish(outcome ? { result: 'skipped', skipReason: outcome.skipped } : { result: 'succeeded' });
  return outcome;
}

/** Only for the start of the worker: nothing can be running yet. */
export function failInterruptedRuns(database: Database) {
  database
    .update(scheduleRun)
    .set({
      result: 'failed',
      finishedAt: new Date(),
      timings: sql`json_set(coalesce(${scheduleRun.timings}, '{}'), '$.isCutOff', json('true'))`,
    })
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

type LastRun = NonNullable<ReturnType<typeof findLastRun>>;

/** `findLastRun` for many machines, with one query for all of them. */
export function readLastRuns(database: Reader, taskKey: TaskKey, machineIds: string[]): Map<string, LastRun> {
  const run = alias(scheduleRun, 'run');
  const lastId = database
    .select({ id: run.id })
    .from(run)
    .where(and(eq(run.taskKey, taskKey), eq(run.machineId, machine.id)))
    .orderBy(desc(run.dueAt))
    .limit(1);
  const rows = database
    .select({
      machineId: machine.id,
      startedAt: scheduleRun.startedAt,
      result: scheduleRun.result,
      skipReason: scheduleRun.skipReason,
    })
    .from(machine)
    .innerJoin(scheduleRun, eq(scheduleRun.id, sql`(${lastId})`))
    .where(inArray(machine.id, machineIds))
    .all();
  return new Map(rows.map(({ machineId, ...last }) => [machineId, last]));
}

/** Sorted by when it was due, as in the index. Every run is due after the one before it has started. */
export const findLastRun = (database: Reader, taskKey: TaskKey, machineId: string | null = null) =>
  database
    .select({
      startedAt: scheduleRun.startedAt,
      result: scheduleRun.result,
      skipReason: scheduleRun.skipReason,
    })
    .from(scheduleRun)
    .where(isTarget(scheduleRun, { taskKey, machineId }))
    .orderBy(desc(scheduleRun.dueAt))
    .limit(1)
    .get();

/** The row that counts: the machine's own, or else the default. */
export const readSchedule = (database: Reader, taskKey: TaskKey, machineId: string | null = null) =>
  (machineId !== null && database.select().from(schedule).where(isTarget(schedule, { taskKey, machineId })).get()) ||
  database
    .select()
    .from(schedule)
    .where(isTarget(schedule, { taskKey, machineId: null }))
    .get() ||
  taskDefinitions[taskKey].first;

/** What the form of a schedule is filled from. */
export function readScheduleValues(database: Reader, { taskKey, machineId }: ScheduleTarget) {
  const { enabled, intervalSeconds, cronExpression, windowStart, windowEnd } = readSchedule(
    database,
    taskKey,
    machineId,
  );
  return { enabled, timing: { intervalSeconds, cronExpression, windowStart, windowEnd } };
}

/** `readSchedule` for many machines, with one query for all of them. */
export function readSchedules(database: Reader, taskKey: TaskKey) {
  const rows = database.select().from(schedule).where(eq(schedule.taskKey, taskKey)).all();
  const byMachine = new Map(rows.map((row) => [row.machineId, row]));
  return (machineId: string) => byMachine.get(machineId) ?? byMachine.get(null) ?? taskDefinitions[taskKey].first;
}

/**
 * From which age on the data of a task counts as old, in milliseconds. Null when the task is off or never runs again: the page then says
 * that, instead of calling the data old.
 */
export function readOldestAcceptable(database: Reader, taskKey: TaskKey, machineId: string | null = null) {
  const row = readSchedule(database, taskKey, machineId);
  const pauseSeconds = row.enabled ? findLongestPause(row, new Date()) : null;
  return pauseSeconds === null ? null : oldestAcceptable(pauseSeconds);
}
