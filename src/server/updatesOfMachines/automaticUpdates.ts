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
import { machine, schedule, snapshot } from '../database/schema';
import { startUpdateSchedule } from '../jobs/changeJobs';
import { listCheckedMachines } from '../machines/checkedMachines';
import { saveSchedule } from '../schedules/changeSchedules';
import { readSchedule } from '../schedules/schedules';
import { spreadOf } from '../schedules/timing';
import { getWebSettings } from '../settings';
import type { AccessSettings } from '../ssh/access';
import { findUpdatesProblem } from './findUpdatesProblem';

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
export function readWantedUpdates(
  database: Reader,
  machineId: string,
): AutomaticUpdates & { hasOwnSchedule: boolean; problem: string | null } {
  const row = readSchedule(database, taskKey, machineId);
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
  return appliedSchema.safeParse(row?.payload).data ?? { settings: null, problem: null };
}

function saveApplied(transaction: Transaction, machineId: string, applied: Applied) {
  const values = { payload: applied, fetchedAt: new Date() };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: appliedIntegration, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

const isSame = (wanted: AutomaticUpdates, timezone: string, applied: AppliedSettings) =>
  wanted.isOn === applied.isOn &&
  wanted.time === applied.time &&
  // It decides nothing without a time.
  (wanted.time === null || timezone === applied.timezone);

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

/** After the role has run. The owner can have changed the schedule meanwhile, and then it is still not applied. */
export function saveAppliedUpdates(transaction: Transaction, machineId: string, settings: AppliedSettings) {
  saveApplied(transaction, machineId, { settings, problem: null });
  if (isSame(readWantedUpdates(transaction, machineId), settings.timezone, settings)) {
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
export function findUnappliedReason(database: Reader, machineId: string, timezone: string): string | null {
  const wanted = readWantedUpdates(database, machineId);
  if (wanted.problem) return wanted.problem;
  const { settings, problem } = readApplied(database, machineId);
  // Its rules can be older too, such as which packages are left out.
  if (!settings) return problem ?? 'It was set up by an older version of Fleet, and has the rules of that one';
  // A try that failed can have changed a part of it.
  if (problem) return problem;
  return isSame(wanted, timezone, settings) ? null : 'Fleet has not changed it on the machine yet';
}

/** For the pages of schedules: what the machine says, or on how many machines the default is missing. */
export function describeUnapplied(
  database: Reader,
  machineId: string | null,
  machines: readonly { id: string }[],
): string | null {
  const settings = getWebSettings();
  const findReason = (id: string) =>
    findUpdatesProblem(database, id, settings) ? null : findUnappliedReason(database, id, settings.FLEET_TIMEZONE);
  if (machineId !== null) return findReason(machineId);
  const count = machines.filter(({ id }) => findReason(id) !== null).length;
  if (count === 0) return null;
  return `${count === 1 ? '1 machine does' : `${count} machines do`} not follow its schedule yet. The tab Updates of the machine says why`;
}

/** Starts the job that brings a saved schedule to the machine, or a saved default to each machine that follows it. */
export function applyKeptSchedule(
  database: Database,
  { machineId }: Pick<ScheduleTarget, 'machineId'>,
  options: { actor: string; settings: AccessSettings & { FLEET_TIMEZONE: string } },
) {
  const ids = machineId === null ? listCheckedMachines(database).map(({ id }) => id) : [machineId];
  for (const id of ids) {
    if (findUpdatesProblem(database, id, options.settings)) continue;
    if (!findUnappliedReason(database, id, options.settings.FLEET_TIMEZONE)) continue;
    if (machineId === null && readWantedUpdates(database, id).hasOwnSchedule) continue;
    const started = startUpdateSchedule(database, id, options);
    if (!started.ok) {
      database.transaction((transaction) => saveApplyProblem(transaction, id, started.problem), {
        behavior: 'immediate',
      });
    }
  }
}

/**
 * Saves the machine's own schedule, and starts the job that brings it to the machine. When that cannot start now, the schedule stays and the
 * page says that the machine does not follow it yet.
 */
export function saveAutomaticUpdates(
  database: Database,
  { machineId, isOn, time }: AutomaticUpdatesChange,
  options: { actor: string; settings: AccessSettings & { FLEET_TIMEZONE: string } },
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
export function readAutomaticSince(
  database: Reader,
  {
    id,
    isCentral,
    manageLevel,
    createdAt,
  }: Pick<typeof machine.$inferSelect, 'id' | 'isCentral' | 'manageLevel' | 'createdAt'>,
  roleCode: string | null,
): Date | null {
  // The installer turns them on for the central machine, whatever its level and its schedule.
  const isAutomatic =
    isCentral || (readWantedUpdates(database, id).isOn && manageLevel === 'manage' && !isProxmoxNode(roleCode));
  return isAutomatic ? (readAppliedAt(database, id) ?? createdAt) : null;
}
