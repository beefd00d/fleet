import { and, eq, isNotNull } from 'drizzle-orm';
import {
  fleetTaskKeys,
  isMachineTask,
  machineTaskKeys,
  taskDefinitions,
  type ScheduleTarget,
  type TaskKey,
  type Timing,
} from '../../shared';
import type { Reader } from '../database/connection';
import { integrationState, schedule, taskRequest } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { listCheckedMachines } from '../machines/checkedMachines';
import { describeUnapplied } from '../updatesOfMachines/automaticUpdates';
import {
  areSameValues,
  describeLimits,
  describeValues,
  findTargetProblem,
  findTimingProblem,
  isExactTime,
  type ScheduleValues,
} from './changeSchedules';
import { countFrom, findLastRun, isBuilt, isTarget, readSchedule, type Schedule } from './schedules';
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

type CheckedMachine = ReturnType<typeof listCheckedMachines>[number];

/** All schedules for the page in Settings: those of Fleet, and the defaults of the machines. */
export function listSchedules(database: Reader, now = new Date()) {
  const machines = listCheckedMachines(database);
  return [...fleetTaskKeys, ...machineTaskKeys]
    .filter(isBuilt)
    .map((taskKey) => describeSchedule(database, { taskKey, machineId: null }, { machines, now }));
}

/** The schedules that count for one machine. Empty for one on which Fleet does nothing by itself. */
export function listMachineSchedules(database: Reader, machineId: string, now = new Date()) {
  const machines = listCheckedMachines(database).filter(({ id }) => id === machineId);
  if (machines.length === 0) return [];
  return machineTaskKeys
    .filter((taskKey) => findTargetProblem(database, { taskKey, machineId }) === null)
    .map((taskKey) => describeSchedule(database, { taskKey, machineId }, { machines, now }));
}

export type ShownSchedule = ReturnType<typeof describeSchedule>;

const ownRowOf = (database: Reader, target: ScheduleTarget): Schedule | undefined =>
  database.select().from(schedule).where(isTarget(schedule, target)).get();

function describeSchedule(
  database: Reader,
  target: ScheduleTarget,
  { machines, now }: { machines: CheckedMachine[]; now: Date },
) {
  const { taskKey, machineId } = target;
  const { title, offWarning, isKeptByMachine = false, minimumSeconds, maximum, first } = taskDefinitions[taskKey];
  const values = readSchedule(database, taskKey, machineId);
  const usual = machineId === null ? first : readSchedule(database, taskKey);
  const { enabled, intervalSeconds, cronExpression, windowStart, windowEnd } = values;
  const isForAll = isMachineTask(taskKey) && machineId === null;
  const isOwnTime = machineId !== null && isExactTime(taskKey, values) && ownRowOf(database, target) !== undefined;
  const ownMachines = isForAll ? listOwnMachines(database, taskKey, machines) : [];
  return {
    ...target,
    title,
    enabled,
    timing: { intervalSeconds, cronExpression, windowStart, windowEnd },
    description: describeValues(values),
    /** What Reset to default brings back. Null when the schedule is that already. */
    usual: areSameValues(values, usual) && !isOwnTime ? null : describeValues(usual),
    offWarning: offWarning ?? null,
    minimumSeconds,
    maximumSeconds: maximum?.seconds ?? null,
    limits: describeLimits(target),
    /** The machines that do not follow this default. */
    ownMachines,
    isForAll,
    isKeptByMachine,
    /** Only for a schedule that the machine keeps: null when it has the time already. */
    applyProblem: isKeptByMachine ? describeUnapplied(database, machineId, machines) : null,
    isWaiting: isWaitingFor(database, target, isForAll),
    lastRun: isForAll ? summarizeRuns(database, taskKey, machines) : findShownRun(database, target),
    nextRuns: enabled && !isKeptByMachine ? listShownRuns(database, target, { values, now, machines }) : [],
  };
}

function listOwnMachines(database: Reader, taskKey: TaskKey, machines: CheckedMachine[]) {
  const ownIds = new Set(
    database
      .select({ machineId: schedule.machineId })
      .from(schedule)
      .where(and(eq(schedule.taskKey, taskKey), isNotNull(schedule.machineId)))
      .all()
      .map(({ machineId }) => machineId),
  );
  return machines.filter(({ id }) => ownIds.has(id)).map(({ id, name }) => ({ id, name }));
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
  if (result === 'failed') return 'Failed. The reason is in the log of the worker';
  return result === 'skipped' ? `Skipped. ${skipReason ?? ''}` : 'Worked';
}

/** One line about the last run on each machine. */
function summarizeRuns(database: Reader, taskKey: TaskKey, machines: CheckedMachine[]): LastRun | null {
  const runs = machines.flatMap(({ id, name }) => {
    const run = findLastRun(database, taskKey, id);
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
        : `No failure on ${runs.length} of ${machines.length} machines`,
    hasFailed: failed.length > 0,
    isRunning: runs.some(({ result }) => result === 'running'),
  };
}

interface RunsOptions {
  values: ScheduleValues;
  now: Date;
  machines: CheckedMachine[];
}

/** When the scheduler would start the task with these values. A default is followed by several machines, each at its own time. */
function listShownRuns(database: Reader, target: ScheduleTarget, { values, now, machines }: RunsOptions): ShownRun[] {
  const { taskKey, machineId } = target;
  const findRuns = (place: ScheduleTarget) => {
    const lastStart = findLastStart(database, place);
    const own = ownRowOf(database, place);
    const usual = ownRowOf(database, { taskKey, machineId: null });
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
  const ownIds = new Set(listOwnMachines(database, taskKey, machines).map(({ id }) => id));
  return machines
    .filter(({ id }) => !ownIds.has(id))
    .flatMap(({ id, name }) => findRuns({ taskKey, machineId: id }).map((moment) => ({ moment, name })))
    .sort((first, second) => first.moment.getTime() - second.moment.getTime())
    .slice(0, runsShown)
    .map(({ moment, name }) => ({ at: show(moment), machineName: name }));
}

function findLastStart(database: Reader, { taskKey, machineId }: ScheduleTarget): Date | null {
  const { integration } = taskDefinitions[taskKey];
  if (integration) return findPoll(database, integration)?.lastAttemptAt ?? null;
  return findLastRun(database, taskKey, machineId)?.startedAt ?? null;
}

/** What the owner reads before saving: why it cannot be, or the next runs. */
export function previewSchedule(
  database: Reader,
  { timing, ...target }: ScheduleTarget & { timing: Timing },
  now = new Date(),
): { problem: string } | { runs: ShownRun[] } {
  const problem = findTargetProblem(database, target) ?? findTimingProblem(target, timing);
  if (problem) return { problem };
  const machines = listCheckedMachines(database);
  return { runs: listShownRuns(database, target, { values: { ...timing, enabled: true }, now, machines }) };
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
  const machines = new Map(listCheckedMachines(database).map((machine) => [machine.id, machine]));
  return [...fleetTaskKeys, ...machineTaskKeys].filter(isBuilt).flatMap((taskKey) => {
    const { title, offWarning: warning } = taskDefinitions[taskKey];
    if (!warning) return [];
    return rows
      .filter((row) => row.taskKey === taskKey)
      .flatMap(({ machineId }): OffTask[] => {
        if (machineId === null) return [{ taskKey, title, warning, machine: null }];
        const machine = machines.get(machineId);
        return machine && findTargetProblem(database, { taskKey, machineId }) === null
          ? [{ taskKey, title, warning, machine: { id: machine.id, name: machine.name } }]
          : [];
      });
  });
}
