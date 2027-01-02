import { eq } from 'drizzle-orm';
import {
  describeShown,
  fleetTaskKeys,
  isMachineTask,
  machineTaskKeys,
  taskDefinitions,
  type ScheduleTarget,
  type TaskKey,
  type Timing,
} from '../../shared';
import type { Reader } from '../database/connection';
import { integrationState, machine, role, schedule, taskRequest } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readTaskMachines, type listCheckedMachines } from '../machines/checkedMachines';
import { getWebSettings } from '../settings';
import { getTimezone, readOffsetMinutes } from '../timezone';
import { describeUnapplied } from '../updatesOfMachines/automaticUpdates';
import { readUpdatesProblems } from '../updatesOfMachines/findUpdatesProblem';
import {
  areSameValues,
  describeLimits,
  findTargetProblem,
  findTimingProblem,
  showValues,
  type ScheduleValues,
} from './changeSchedules';
import { readAlwaysSkipped } from './alwaysSkipped';
import { readFirstSchedule } from './firstSchedules';
import { countFrom, findLastRun, isTarget, readLastRuns, type Schedule } from './schedules';
import { listNextRuns, spreadOf } from './timing';

const runsShown = 3;
/** Below this, runs in the same minute would look the same. */
const secondsShownBelow = 120;

export interface ShownRun {
  at: string;
  /** Only where one list has the runs of several machines. */
  machineName: string | null;
}

interface LastRun {
  at: string;
  result: string;
  hasFailed: boolean;
  isRunning: boolean;
}

type LastRuns = ReturnType<typeof readLastRuns>;
type CheckedMachine = ReturnType<typeof listCheckedMachines>[number];

/** All schedules for the page in Settings: those of Fleet, and the defaults of the machines. */
export function listSchedules(database: Reader, now = new Date()) {
  const listMachines = readWorkingMachines(database);
  return [...fleetTaskKeys, ...machineTaskKeys].map((taskKey) =>
    describeSchedule(database, { taskKey, machineId: null }, { machines: listMachines(taskKey), now }),
  );
}

/** The schedules that count for one machine. Empty for one on which Fleet does nothing by itself. */
export function listMachineSchedules(database: Reader, machineId: string, now = new Date()) {
  const machinesOf = readTaskMachines(database);
  const findAlwaysSkipped = readAlwaysSkipped(database);
  return machineTaskKeys
    .filter((taskKey) => findTargetProblem(database, { taskKey, machineId }) === null)
    .map((taskKey) => {
      const machines = machinesOf(taskKey).filter(({ id }) => id === machineId);
      const [target] = machines;
      const notHere = target ? findAlwaysSkipped(taskKey, target) : null;
      return describeSchedule(database, { taskKey, machineId }, { machines, now, notHere });
    });
}

/** Gives the machines on which a task does something: not one that it always skips. Reads them once for all tasks. */
function readWorkingMachines(database: Reader) {
  const machinesOf = readTaskMachines(database);
  const findAlwaysSkipped = readAlwaysSkipped(database);
  return (taskKey: TaskKey): CheckedMachine[] => {
    if (!isMachineTask(taskKey)) return [];
    const machines = machinesOf(taskKey).filter((target) => findAlwaysSkipped(taskKey, target) === null);
    return taskDefinitions[taskKey].needsWindow ? listChangeableMachines(database, machines) : machines;
  };
}

function listChangeableMachines(database: Reader, machines: CheckedMachine[]): CheckedMachine[] {
  const problemOf = readUpdatesProblems(database, getWebSettings());
  const allowed = new Set(
    database
      .select({ target: machine, mainRoleCode: role.code })
      .from(machine)
      .leftJoin(role, eq(machine.primaryRoleId, role.id))
      .all()
      .filter((judged) => problemOf(judged) === null)
      .map(({ target }) => target.id),
  );
  return machines.filter(({ id }) => allowed.has(id));
}

export type ShownSchedule = ReturnType<typeof describeSchedule>;

/** The rows of a task, by machine. The one of the default is under null. */
const readRows = (database: Reader, taskKey: TaskKey): Map<string | null, Schedule> =>
  new Map(
    database
      .select()
      .from(schedule)
      .where(eq(schedule.taskKey, taskKey))
      .all()
      .map((row) => [row.machineId, row]),
  );

function describeSchedule(
  database: Reader,
  target: ScheduleTarget,
  { machines, now, notHere = null }: { machines: CheckedMachine[]; now: Date; notHere?: string | null },
) {
  const { taskKey, machineId } = target;
  const { title, offWarning, isKeptByMachine = false, needsWindow = false } = taskDefinitions[taskKey];
  const { minimumSeconds, maximum } = taskDefinitions[taskKey];
  const first = readFirstSchedule(taskKey);
  const offsetMinutes = readOffsetMinutes(now);
  const rows = readRows(database, taskKey);
  const byDefault = rows.get(null) ?? first;
  const values = rows.get(machineId) ?? byDefault;
  const usual = machineId === null ? first : byDefault;
  const { enabled, intervalSeconds, cronExpression, windowStart, windowEnd } = values;
  const isForAll = isMachineTask(taskKey) && machineId === null;
  const hasOwn = machineId !== null && rows.has(machineId);
  const ownMachines = isForAll ? machines.filter(({ id }) => rows.has(id)).map(({ id, name }) => ({ id, name })) : [];
  const lastRuns = isMachineTask(taskKey)
    ? readLastRuns(
        database,
        taskKey,
        machines.map(({ id }) => id),
      )
    : new Map<never, never>();
  return {
    ...target,
    title,
    enabled,
    /** Why Fleet always skips the task on this machine, whatever the schedule says. */
    notHere,
    /** In UTC. */
    timing: { intervalSeconds, cronExpression, windowStart, windowEnd },
    /** The one that the times are shown and entered in, and how far it is ahead of UTC now. */
    timezone: getTimezone(),
    offsetMinutes,
    /** Also of a task that is off: when it runs once it is on. */
    description: describeShown(values, offsetMinutes),
    /** What Reset to default brings back. Null when the schedule is that already. One of its own can be the same, and does not follow. */
    usual: areSameValues(values, usual) && !hasOwn ? null : showValues(usual),
    offWarning: offWarning ?? null,
    minimumSeconds,
    maximumSeconds: maximum?.seconds ?? null,
    limits: describeLimits(target),
    /** The machines that do not follow this default. */
    ownMachines,
    isForAll,
    isKeptByMachine,
    needsWindow,
    /** Only for a schedule that the machine keeps: null when it has the time already. */
    applyProblem: isKeptByMachine ? describeUnapplied(database, machineId) : null,
    isWaiting: isWaitingFor(database, target, isForAll),
    lastRun: isForAll ? summarizeRuns(lastRuns, machines) : findShownRun(database, target),
    nextRuns:
      enabled && !isKeptByMachine ? listShownRuns(database, target, { values, now, machines, rows, lastRuns }) : [],
  };
}

const isWaitingFor = (database: Reader, target: ScheduleTarget, isForAll: boolean) =>
  Boolean(
    database
      .select({ id: taskRequest.id })
      .from(taskRequest)
      .where(isForAll ? eq(taskRequest.taskKey, target.taskKey) : isTarget(taskRequest, target))
      .limit(1)
      .get(),
  );

const findPoll = (database: Reader, integration: string) =>
  database.select().from(integrationState).where(eq(integrationState.integration, integration)).get();

function findShownRun(database: Reader, { taskKey, machineId }: ScheduleTarget): LastRun | null {
  const { integration } = taskDefinitions[taskKey];
  if (integration) {
    const poll = findPoll(database, integration);
    if (!poll?.lastAttemptAt) return null;
    const at = formatMoment(poll.lastAttemptAt, 'medium');
    return { at, result: poll.problem ?? 'Worked', hasFailed: poll.problem !== null, isRunning: false };
  }
  const run = findLastRun(database, taskKey, machineId);
  if (!run?.startedAt) return null;
  return {
    at: formatMoment(run.startedAt),
    result: describeResult(run),
    hasFailed: run.result === 'failed',
    isRunning: run.result === 'running',
  };
}

function describeResult({
  result,
  skipReason,
}: Pick<NonNullable<ReturnType<typeof findLastRun>>, 'result' | 'skipReason'>) {
  if (result === 'running') return 'Running now';
  if (result === 'failed') return 'Failed. The worker log has the reason';
  return result === 'skipped' ? `Skipped. ${skipReason ?? ''}` : 'Worked';
}

/** One line about the last run on each machine. */
function summarizeRuns(lastRuns: LastRuns, machines: CheckedMachine[]): LastRun | null {
  const runs = machines.flatMap(({ id, name }) => {
    const run = lastRuns.get(id);
    return run?.startedAt ? [{ name, result: run.result, startedAt: run.startedAt }] : [];
  });
  const [latest] = runs.toSorted((first, second) => second.startedAt.getTime() - first.startedAt.getTime());
  if (!latest) return null;
  const failed = runs.filter(({ result }) => result === 'failed').map(({ name }) => name ?? 'a machine');
  return {
    at: formatMoment(latest.startedAt),
    result:
      failed.length > 0
        ? `Failed on ${failed.join(', ')}`
        : `No failures on ${runs.length} of ${machines.length} machines`,
    hasFailed: failed.length > 0,
    isRunning: runs.some(({ result }) => result === 'running'),
  };
}

interface RunsOptions {
  values: ScheduleValues;
  now: Date;
  machines: CheckedMachine[];
  rows: ReturnType<typeof readRows>;
  lastRuns: LastRuns;
}

/** When the scheduler would start the task with these values. A default is followed by several machines, each at its own time. */
function listShownRuns(database: Reader, target: ScheduleTarget, options: RunsOptions): ShownRun[] {
  const { taskKey, machineId } = target;
  const { values, now, machines, rows, lastRuns } = options;
  const findRuns = (place: ScheduleTarget) => {
    const lastStart =
      place.machineId === null ? findLastStart(database, taskKey) : (lastRuns.get(place.machineId)?.startedAt ?? null);
    const own = rows.get(place.machineId);
    const usual = rows.get(null);
    // Saving the values of the default leaves the machine with the row of the default. Any others make a row that is changed now.
    const row = [own, usual].find((one) => one && areSameValues(one, values)) ?? {
      ...values,
      createdAt: (machineId === null ? usual : own)?.createdAt ?? now,
      updatedAt: now,
    };
    const after = countFrom({ ...row, taskKey }, lastStart);
    const spread = place.machineId === null ? null : spreadOf(taskKey, place.machineId);
    return listNextRuns(values, { after, now, spread }, runsShown);
  };
  const needsSeconds = values.intervalSeconds !== null && values.intervalSeconds < secondsShownBelow;
  const show = (moment: Date) => (moment <= now ? 'Now' : formatMoment(moment, needsSeconds ? 'medium' : 'short'));
  if (!isMachineTask(taskKey) || machineId !== null) {
    return findRuns(target).map((moment) => ({ at: show(moment), machineName: null }));
  }
  return machines
    .filter(({ id }) => !rows.has(id))
    .flatMap(({ id, name }) => findRuns({ taskKey, machineId: id }).map((moment) => ({ moment, name })))
    .sort((first, second) => first.moment.getTime() - second.moment.getTime())
    .slice(0, runsShown)
    .map(({ moment, name }) => ({ at: show(moment), machineName: name }));
}

/** Of a task of Fleet itself. */
function findLastStart(database: Reader, taskKey: TaskKey): Date | null {
  const { integration } = taskDefinitions[taskKey];
  if (integration) return findPoll(database, integration)?.lastAttemptAt ?? null;
  return findLastRun(database, taskKey)?.startedAt ?? null;
}

/** What the owner reads before saving: why it cannot be, or the next runs. */
export function previewSchedule(
  database: Reader,
  { timing, ...target }: ScheduleTarget & { timing: Timing },
  now = new Date(),
): { problem: string } | { runs: ShownRun[] } {
  const problem = findTargetProblem(database, target) ?? findTimingProblem(target, timing);
  if (problem) return { problem };
  const { taskKey } = target;
  const machines = readWorkingMachines(database)(taskKey);
  const rows = readRows(database, taskKey);
  const lastRuns = readLastRuns(
    database,
    taskKey,
    machines.map(({ id }) => id),
  );
  const values = { ...timing, enabled: true };
  return { runs: listShownRuns(database, target, { values, now, machines, rows, lastRuns }) };
}

export interface OffTask {
  taskKey: TaskKey;
  title: string;
  warning: string;
  /** Null when it is off for Fleet, or for every machine without a schedule of its own. */
  machine: { id: string; name: string | null } | null;
}

/** The tasks whose absence the owner must keep seeing. */
export function listOffTasks(database: Reader): OffTask[] {
  const rows = database.select().from(schedule).where(eq(schedule.enabled, false)).all();
  const machinesOf = readTaskMachines(database);
  const findAlwaysSkipped = readAlwaysSkipped(database);
  return [...fleetTaskKeys, ...machineTaskKeys].flatMap((taskKey) => {
    const { title, offWarning: warning } = taskDefinitions[taskKey];
    if (!warning) return [];
    return rows
      .filter((row) => row.taskKey === taskKey)
      .flatMap(({ machineId }): OffTask[] => {
        if (machineId === null) return [{ taskKey, title, warning, machine: null }];
        const target = isMachineTask(taskKey) && machinesOf(taskKey).find(({ id }) => id === machineId);
        return target &&
          findTargetProblem(database, { taskKey, machineId }) === null &&
          findAlwaysSkipped(taskKey, target) === null
          ? [{ taskKey, title, warning, machine: { id: target.id, name: target.name } }]
          : [];
      });
  });
}
