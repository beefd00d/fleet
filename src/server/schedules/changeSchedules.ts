import {
  describeInterval,
  describeShown,
  describeInUtc,
  isDaily,
  isMachineTask,
  taskDefinitions,
  type ChangeResult,
  type ScheduleChange,
  type ScheduleTarget,
  type TaskDefinition,
  type Timing,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { schedule } from '../database/schema';
import { recordEvent } from '../events/events';
import { readTaskMachines } from '../machines/checkedMachines';
import { getWebSettings } from '../settings';
import { findUpdatesProblem } from '../updatesOfMachines/findUpdatesProblem';
import { readOffsetMinutes } from '../timezone';
import { readAlwaysSkipped } from './alwaysSkipped';
import { keepSchedulesInUtc } from './convertSchedules';
import { readFirstSchedule } from './firstSchedules';
import { isTarget, readSchedule, requestTask } from './schedules';
import { findLongestPause, findShortestPause } from './timing';

export type ScheduleValues = Timing & { enabled: boolean };

const valuesOf = ({ enabled, intervalSeconds, cronExpression, windowStart, windowEnd }: ScheduleValues) => ({
  enabled,
  intervalSeconds,
  cronExpression,
  windowStart,
  windowEnd,
});

export const areSameValues = (first: ScheduleValues, second: ScheduleValues) =>
  JSON.stringify(valuesOf(first)) === JSON.stringify(valuesOf(second));

/** For a page, in the timezone that the owner chose. */
export const showValues = (values: ScheduleValues) =>
  values.enabled ? describeShown(values, readOffsetMinutes()) : 'Off';

/** For a text that is saved. */
const describeValues = (values: ScheduleValues) => (values.enabled ? describeInUtc(values) : 'Off');

const describeMinimum = ({ minimumSeconds, minimumReason }: TaskDefinition) =>
  `At most ${describeInterval(minimumSeconds).toLowerCase()}. ${minimumReason}`;
const describeMaximum = ({ seconds, reason }: NonNullable<TaskDefinition['maximum']>) =>
  `At least ${describeInterval(seconds).toLowerCase()}. ${reason}`;

/** What the shortest and the longest schedule of a task are and why, for the owner. */
export function describeLimits({ taskKey }: Pick<ScheduleTarget, 'taskKey'>) {
  const definition = taskDefinitions[taskKey];
  const { maximum } = definition;
  return `${describeMinimum(definition)}${maximum ? `. ${describeMaximum(maximum)}` : ''}`;
}

/** Why the task cannot have this schedule, or null. */
export function findTimingProblem(target: Pick<ScheduleTarget, 'taskKey'>, timing: Timing): string | null {
  const definition = taskDefinitions[target.taskKey];
  const { minimumSeconds, maximum } = definition;
  const shortest = findShortestPause(timing, minimumSeconds);
  if (shortest === null) {
    return 'This cron expression is not valid or never runs. It needs five fields: minute, hour, day of the month, month and day of the week';
  }
  if (definition.needsWindow && (timing.windowStart === null || timing.cronExpression === null)) {
    return 'Choose a day, and when the window starts and ends';
  }
  if (timing.windowStart !== null && timing.windowStart === timing.windowEnd) {
    return 'The window must not end at the time it starts';
  }
  if (shortest < minimumSeconds) return describeMinimum(definition);
  if (definition.isKeptByMachine && !isDaily(timing)) return 'The machine does this once a day. Choose a time of day';
  const longest = maximum ? findLongestPause(timing, new Date()) : null;
  return maximum && (longest ?? Infinity) > maximum.seconds ? describeMaximum(maximum) : null;
}

/** Why there is no such schedule, or null. */
export function findTargetProblem(database: Reader, { taskKey, machineId }: ScheduleTarget): string | null {
  if (machineId === null) return null;
  if (!isMachineTask(taskKey)) return 'This task does not run on a machine';
  if (!readTaskMachines(database)(taskKey).some(({ id }) => id === machineId)) {
    return 'Fleet does nothing automatically on this machine';
  }
  const { isKeptByMachine, needsWindow } = taskDefinitions[taskKey];
  // They change the machine, and nobody would bring a time that it keeps itself to it.
  return isKeptByMachine || needsWindow ? findUpdatesProblem(database, machineId, getWebSettings()) : null;
}

/** A machine that keeps the time itself takes exactly this one, and spreads the same time of the default. So it needs a row of its own. */
export const isExactTime = (taskKey: ScheduleTarget['taskKey'], values: ScheduleValues) =>
  Boolean(taskDefinitions[taskKey].isKeptByMachine) &&
  values.enabled &&
  values.cronExpression !== null &&
  values.windowStart === null;

const refuse = (problem: string): ChangeResult => ({ ok: false, problem });

/** The worker reads the row each second, so the change works at once. */
export function saveSchedule(
  database: Database,
  { timing, enabled, ...target }: ScheduleChange,
  actor: string,
): ChangeResult {
  // Whoever turns it off does not see the fields, so what is in them cannot be in the way.
  const problem = findTargetProblem(database, target) ?? (enabled ? findTimingProblem(target, timing) : null);
  if (problem) return refuse(problem);
  const chooseValues = (reader: Reader) =>
    enabled ? { ...timing, enabled } : { ...readSchedule(reader, target.taskKey, target.machineId), enabled };
  return writeValues(database, target, chooseValues, actor);
}

/** A machine follows the default again. The default itself goes back to what a new Fleet has. */
export function resetSchedule(database: Database, target: ScheduleTarget, actor: string): ChangeResult {
  const problem = findTargetProblem(database, target);
  if (problem) return refuse(problem);
  const readDefault = (reader: Reader) =>
    target.machineId === null ? readFirstSchedule(target.taskKey) : readSchedule(reader, target.taskKey);
  return writeValues(database, target, readDefault, actor, true);
}

function writeValues(
  database: Database,
  target: ScheduleTarget,
  chooseValues: (reader: Reader) => ScheduleValues,
  actor: string,
  isReset = false,
): ChangeResult {
  // A full disk can have put this off. What is saved now is in UTC, and would be converted once more.
  keepSchedulesInUtc(database);
  return database.transaction(
    (transaction) => {
      const { taskKey, machineId } = target;
      const before = readSchedule(transaction, taskKey, machineId);
      const after = valuesOf(chooseValues(transaction));
      const isExact = machineId !== null && !isReset && isExactTime(taskKey, after);
      const isDefault = machineId !== null && !isExact && areSameValues(after, readSchedule(transaction, taskKey));
      const hasRow = 'machineId' in before && before.machineId === machineId;
      if (isDefault) {
        // Without a row of its own, the machine also follows later changes of the default.
        transaction.delete(schedule).where(isTarget(schedule, target)).run();
      } else if (!areSameValues(before, after) || (isExact && !hasRow)) {
        writeRow(transaction, target, after);
      }
      if (!areSameValues(before, after)) {
        recordEvent(transaction, {
          machineId,
          type: 'schedule_changed',
          message: `Changed the schedule of "${taskDefinitions[taskKey].title}": ${describeValues(before)} → ${describeValues(after)}`,
          actor,
        });
      }
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

function writeRow(transaction: Transaction, target: ScheduleTarget, values: ScheduleValues) {
  // A machine that keeps the time itself does not have the new one yet.
  const row = { ...values, appliedAt: null, applyProblem: null };
  const { changes } = transaction.update(schedule).set(row).where(isTarget(schedule, target)).run();
  if (changes === 0) {
    transaction
      .insert(schedule)
      .values({ ...target, ...row })
      .run();
  }
}

/** For a machine, or for all of them when a task of machines is asked for without one. */
export function runTaskNow(database: Database, target: ScheduleTarget, actor: string): ChangeResult {
  const { taskKey, machineId } = target;
  const problem = findTargetProblem(database, target);
  if (problem) return refuse(problem);
  const { isKeptByMachine, needsWindow } = taskDefinitions[taskKey];
  if (isKeptByMachine) return refuse('The machine starts this itself');
  if (needsWindow) return refuse("This only happens in its window. To restart now, use the machine's Updates tab");
  if (!isMachineTask(taskKey) || machineId !== null) {
    requestTask(database, { taskKey, machineId, actor });
    return { ok: true };
  }
  const checked = readTaskMachines(database)(taskKey);
  if (checked.length === 0) return refuse('Fleet does not check any machines yet');
  const findAlwaysSkipped = readAlwaysSkipped(database);
  const machines = checked.filter((candidate) => findAlwaysSkipped(taskKey, candidate) === null);
  if (machines.length === 0) return refuse('Fleet always skips this task on all of your machines');
  database.transaction((transaction) =>
    machines.forEach(({ id }) => requestTask(transaction, { taskKey, machineId: id, actor })),
  );
  return { ok: true };
}
