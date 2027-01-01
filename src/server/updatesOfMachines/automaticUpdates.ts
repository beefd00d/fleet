import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  automaticUpdatesSchema,
  dailyExpression,
  isProxmoxNode,
  toCronExpression,
  type AutomaticUpdates,
  type AutomaticUpdatesChange,
  type ChangeResult,
  type ScheduleTarget,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { machine, role, schedule, snapshot } from '../database/schema';
import { startUpdateSchedule } from '../jobs/changeJobs';
import { listCheckedMachines } from '../machines/checkedMachines';
import { saveSchedule } from '../schedules/changeSchedules';
import { readSchedule, readSchedules } from '../schedules/schedules';
import { spreadOf } from '../schedules/timing';
import { getWebSettings } from '../settings';
import { getTimezone } from '../timezone';
import type { AccessSettings } from '../ssh/access';
import { findUpdatesProblem, readUpdatesProblems } from './findUpdatesProblem';

const taskKey = 'automatic_updates';
const minutesPerHour = 60;
const minutesPerDay = 24 * minutesPerHour;
/** A time that all machines share is moved by up to this long, so that they do not update at once. */
const spreadMinutes = 60;

const toTime = (minuteOfDay: number) => {
  const minute = Math.floor(minuteOfDay) % minutesPerDay;
  return [Math.floor(minute / minutesPerHour), minute % minutesPerHour]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
};

/** What the schedule asks of the machine. `problem` says why its time cannot be followed; the time of the system counts then. */
export const readWantedUpdates = (database: Reader, machineId: string): WantedUpdates =>
  describeWanted(readSchedule(database, taskKey, machineId), machineId);

type WantedUpdates = AutomaticUpdates & { hasOwnSchedule: boolean; problem: string | null };

function describeWanted(row: ReturnType<typeof readSchedule>, machineId: string): WantedUpdates {
  const hasOwnSchedule = 'machineId' in row && row.machineId !== null;
  const wanted = { isOn: row.enabled, hasOwnSchedule, time: null, problem: null };
  // Once a day is all that an interval can mean here.
  if (row.cronExpression === null) return wanted;
  const [, minute, hour] = dailyExpression.exec(row.cronExpression) ?? [];
  const start = Number(hour) * minutesPerHour + Number(minute);
  if (Number.isNaN(start) || start >= minutesPerDay) {
    return { ...wanted, problem: 'A machine installs its updates once a day, at one time. Choose a time of day' };
  }
  const spread = spreadOf(taskKey, machineId);
  if (row.windowStart !== null && row.windowEnd !== null) {
    const minutes = (row.windowEnd - row.windowStart + minutesPerDay) % minutesPerDay || minutesPerDay;
    return { ...wanted, time: toTime(row.windowStart + spread * minutes) };
  }
  return { ...wanted, time: toTime(start + (hasOwnSchedule ? 0 : spread * spreadMinutes)) };
}

/** The name in the table `snapshot`. */
const appliedIntegration = 'automatic_updates';
const appliedSchema = z.object({
  /** What the role wrote on the machine the last time. */
  settings: automaticUpdatesSchema.extend({ timezone: z.string() }).nullable(),
  /** Why the last try after that failed. */
  problem: z.string().nullable(),
});
type Applied = z.infer<typeof appliedSchema>;
export type AppliedSettings = NonNullable<Applied['settings']>;

function readApplied(database: Reader, machineId: string): Applied {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, appliedIntegration)))
    .get();
  return parseApplied(row?.payload);
}

const parseApplied = (payload: unknown): Applied =>
  appliedSchema.safeParse(payload).data ?? { settings: null, problem: null };

function saveApplied(transaction: Transaction, machineId: string, applied: Applied) {
  const values = { payload: applied, fetchedAt: new Date() };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: appliedIntegration, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

const isSame = (wanted: AutomaticUpdates, applied: AppliedSettings) =>
  wanted.isOn === applied.isOn &&
  wanted.time === applied.time &&
  // It decides nothing without a time.
  (wanted.time === null || getTimezone() === applied.timezone);

const setOwnRow = (
  transaction: Transaction,
  machineId: string,
  values: Pick<typeof schedule.$inferInsert, 'appliedAt' | 'applyProblem'>,
) =>
  transaction
    .update(schedule)
    // These say nothing new about the schedule, so its last change stays what it was.
    .set({ ...values, updatedAt: schedule.updatedAt })
    .where(and(eq(schedule.taskKey, taskKey), eq(schedule.machineId, machineId)))
    .run();

/** After the role has run. The owner can have changed the schedule or the timezone meanwhile, and then it is still not applied. */
export function saveAppliedUpdates(transaction: Transaction, machineId: string, settings: AppliedSettings) {
  saveApplied(transaction, machineId, { settings, problem: null });
  if (isSame(readWantedUpdates(transaction, machineId), settings)) {
    setOwnRow(transaction, machineId, { appliedAt: new Date(), applyProblem: null });
  }
}

export function saveApplyProblem(transaction: Transaction, machineId: string, problem: string) {
  saveApplied(transaction, machineId, { ...readApplied(transaction, machineId), problem });
  setOwnRow(transaction, machineId, { applyProblem: problem });
}

/** When the role wrote on the machine last, or failed to. */
export const readAppliedAt = (database: Reader, machineId: string): Date | null =>
  database
    .select({ savedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, appliedIntegration)))
    .get()?.savedAt ?? null;

/** Why the machine does not follow its schedule yet, or null when it does. */
export const findUnappliedReason = (database: Reader, machineId: string): string | null =>
  judgeApplied(readWantedUpdates(database, machineId), readApplied(database, machineId));

function judgeApplied(wanted: WantedUpdates, { settings, problem }: Applied): string | null {
  if (wanted.problem) return wanted.problem;
  // Its rules can be older too, such as which packages are left out.
  if (!settings) return problem ?? 'It was set up by an older version of Fleet, and has the rules of that one';
  // A try that failed can have changed a part of it.
  if (problem) return problem;
  return isSame(wanted, settings) ? null : 'Fleet has not changed it on the machine yet';
}

/** The same as `readWantedUpdates`, `readAppliedAt` and `findUnappliedReason` for many machines, with two queries for all of them. */
export function readAutomaticStates(database: Reader) {
  const scheduleOf = readSchedules(database, taskKey);
  const rows = database
    .select({ machineId: snapshot.machineId, payload: snapshot.payload, savedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(eq(snapshot.integration, appliedIntegration))
    .all();
  const applied = new Map(rows.map((row) => [row.machineId, row]));
  return (machineId: string) => {
    const wanted = describeWanted(scheduleOf(machineId), machineId);
    const row = applied.get(machineId);
    return {
      isOn: wanted.isOn,
      appliedAt: row?.savedAt ?? null,
      notApplied: judgeApplied(wanted, parseApplied(row?.payload)),
    };
  };
}

/** For the pages of schedules: what the machine says, or on how many machines the default is missing. */
export function describeUnapplied(database: Reader, machineId: string | null): string | null {
  const settings = getWebSettings();
  if (machineId !== null) {
    if (findUpdatesProblem(database, machineId, settings)) return null;
    return findUnappliedReason(database, machineId);
  }
  const problemOf = readUpdatesProblems(database, settings);
  const stateOf = readAutomaticStates(database);
  // `problemOf` lets through only machines that the schedule is for.
  const count = database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.lifecycle, 'active'))
    .all()
    .filter((judged) => problemOf(judged) === null && stateOf(judged.target.id).notApplied !== null).length;
  if (count === 0) return null;
  return `${count === 1 ? '1 machine does' : `${count} machines do`} not follow its schedule yet. The tab Updates of the machine says why`;
}

interface ApplyOptions {
  actor: string;
  settings: AccessSettings;
}

/** Starts the job that brings a saved schedule to the machine, or a saved default to each machine that follows it. */
export function applyKeptSchedule(
  database: Database,
  { machineId }: Pick<ScheduleTarget, 'machineId'>,
  options: ApplyOptions,
) {
  const ids =
    machineId === null
      ? listCheckedMachines(database)
          .map(({ id }) => id)
          .filter((id) => !readWantedUpdates(database, id).hasOwnSchedule)
      : [machineId];
  ids.forEach((id) => bringToMachine(database, id, options));
}

/** The timer on a machine has the timezone in it, so after a change each one with a time of day gets it again. */
export function applyTimezone(database: Database, options: ApplyOptions) {
  listCheckedMachines(database)
    .filter(({ id }) => readWantedUpdates(database, id).time !== null)
    .forEach(({ id }) => bringToMachine(database, id, options));
}

function bringToMachine(database: Database, id: string, options: ApplyOptions) {
  if (findUpdatesProblem(database, id, options.settings) || !findUnappliedReason(database, id)) return;
  const started = startUpdateSchedule(database, id, options);
  if (started.ok) return;
  database.transaction((transaction) => saveApplyProblem(transaction, id, started.problem), { behavior: 'immediate' });
}

/**
 * Saves the machine's own schedule, and starts the job that brings it to the machine. When that cannot start now, the schedule stays and the
 * page says that the machine does not follow it yet.
 */
export function saveAutomaticUpdates(
  database: Database,
  { machineId, isOn, time }: AutomaticUpdatesChange,
  options: ApplyOptions,
): ChangeResult {
  const problem = findUpdatesProblem(database, machineId, options.settings);
  if (problem) return { ok: false, problem };
  const [hour = 0, minute = 0] = time?.split(':').map(Number) ?? [];
  const timing = {
    intervalSeconds: time === null ? minutesPerDay * 60 : null,
    cronExpression: time === null ? null : toCronExpression({ every: 'day' }, hour * minutesPerHour + minute),
    windowStart: null,
    windowEnd: null,
  };
  const saved = saveSchedule(database, { taskKey, machineId, timing, enabled: isOn }, options.actor);
  if (saved.ok) applyKeptSchedule(database, { machineId }, options);
  return saved;
}

/** Since when the machine should install security updates by itself. Null when it should not. */
export function judgeAutomaticSince(
  { isCentral, manageLevel, createdAt }: Pick<typeof machine.$inferSelect, 'isCentral' | 'manageLevel' | 'createdAt'>,
  roleCode: string | null,
  { isOn, appliedAt }: { isOn: boolean; appliedAt: Date | null },
): Date | null {
  // The installer turns them on for the central machine, whatever its level and its schedule.
  const isAutomatic = isCentral || (isOn && manageLevel === 'manage' && !isProxmoxNode(roleCode));
  return isAutomatic ? (appliedAt ?? createdAt) : null;
}
