import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { resetSchedule, runTaskNow, saveSchedule } from '../server/schedules/changeSchedules';
import {
  listMachineSchedules,
  listOffTasks,
  listSchedules,
  previewSchedule,
  type ShownSchedule,
} from '../server/schedules/listSchedules';
import { saveFormChange } from '../server/savedSettings';
import { readScheduleValues } from '../server/schedules/schedules';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { getTimezone, saveTimezone } from '../server/timezone';
import { applyKeptSchedule, applyTimezone } from '../server/updatesOfMachines/automaticUpdates';
import {
  formChangeSchema,
  machineIdSchema,
  noInputSchema,
  previewScheduleSchema,
  saveScheduleSchema,
  scheduleTargetSchema,
  taskDefinitions,
  timezoneSchema,
  type ChangeResult,
  type ScheduleTarget,
  type Timing,
} from '../shared';

const refreshMilliseconds = 30_000;
/** While a run that somebody asked for has not ended. */
const quickRefreshMilliseconds = 2000;

const pauseFor = (schedules: ShownSchedule[] | undefined) =>
  schedules?.some(({ isWaiting, lastRun }) => isWaiting || lastRun?.isRunning)
    ? quickRefreshMilliseconds
    : refreshMilliseconds;

const schedulesKey = ['schedules'];

export const fetchSchedules = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({ schedules: listSchedules(getDatabase()), timezone: getTimezone() }));

export const schedulesQuery = () =>
  queryOptions({
    queryKey: [...schedulesKey, 'all'],
    queryFn: () => fetchSchedules(),
    refetchInterval: ({ state }) => pauseFor(state.data?.schedules),
  });

export const fetchMachineSchedules = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => listMachineSchedules(getDatabase(), data.machineId));

export const machineSchedulesQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...schedulesKey, 'machine', machineId],
    queryFn: () => fetchMachineSchedules({ data: { machineId } }),
    refetchInterval: ({ state }) => pauseFor(state.data),
  });

export const fetchOffTasks = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listOffTasks(getDatabase()));

export const offTasksQuery = () => queryOptions({ queryKey: [...schedulesKey, 'off'], queryFn: () => fetchOffTasks() });

export const fetchSchedulePreview = createServerFn({ method: 'GET' })
  .validator(previewScheduleSchema)
  .handler(({ data }) => previewSchedule(getDatabase(), data));

export const schedulePreviewQuery = (target: ScheduleTarget, timing: Timing) =>
  queryOptions({
    queryKey: [...schedulesKey, 'preview', target, timing],
    queryFn: () => fetchSchedulePreview({ data: { ...target, timing } }),
  });

/** The worker reads the other schedules by itself. */
function bringToMachines(target: ScheduleTarget, result: ChangeResult, actor: string): ChangeResult {
  if (result.ok && taskDefinitions[target.taskKey].isKeptByMachine) {
    applyKeptSchedule(getDatabase(), target, { actor, settings: getWebSettings() });
  }
  return result;
}

export const saveTaskSchedule = createServerFn({ method: 'POST' })
  .validator(saveScheduleSchema)
  .handler(({ data: { taskKey, machineId, ...data }, context }) => {
    const target = { taskKey, machineId };
    const result = saveFormChange(data, readScheduleValues(getDatabase(), target), (values) =>
      saveSchedule(getDatabase(), { ...target, ...values }, actorOf(context)),
    );
    return bringToMachines(target, result, actorOf(context));
  });

export const resetTaskSchedule = createServerFn({ method: 'POST' })
  .validator(scheduleTargetSchema)
  .handler(({ data, context }) =>
    bringToMachines(data, resetSchedule(getDatabase(), data, actorOf(context)), actorOf(context)),
  );

export const changeTimezone = createServerFn({ method: 'POST' })
  .validator(formChangeSchema(timezoneSchema))
  .handler(({ data, context }) => {
    const actor = actorOf(context);
    // Before `getTimezone`, which knows what is saved only once the database is open.
    const database = getDatabase();
    const result = saveFormChange(data, getTimezone(), (timezone) => saveTimezone(database, timezone, actor));
    if (result.ok) applyTimezone(database, { actor, settings: getWebSettings() });
    return result;
  });

export const startTaskNow = createServerFn({ method: 'POST' })
  .validator(scheduleTargetSchema)
  .handler(({ data, context }) => runTaskNow(getDatabase(), data, actorOf(context)));
