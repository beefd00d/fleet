import { and, eq, inArray } from 'drizzle-orm';
import { toCronExpression, type BenchmarkTrigger, type Timing } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { job } from '../database/schema';
import { queueJob, recordJobEvent, type JobOptions, type JobStarted } from '../jobs/changeJobs';
import { saveJobParameters } from '../jobs/jobParameters';
import { readSchedule } from '../schedules/schedules';
import { findNextRun, findOpenWindowEnd, spreadOf } from '../schedules/timing';
import { findWayIn, type AccessSettings } from '../ssh/access';
import { fingerprintOf } from '../ssh/fingerprint';
import { dayOf, endOfDay } from '../systemDetails/dayBounds';
import { getTimezone } from '../timezone';
import { findBenchmarkProblem, isOnSchedule } from './findBenchmarkProblem';

const minute = 60_000;
const day = 24 * 60 * minute;
/** How long a benchmark waits for others when no window says it. */
export const longestWaitMilliseconds = 3 * 60 * minute;
/** The machine settles after its setup, and the owner can close public SSH first. */
const afterSetupMilliseconds = 10 * minute;

/** The job of a benchmark that waits or runs on this machine. */
export const findBenchmarkJob = (database: Reader, machineId: string) =>
  database
    .select()
    .from(job)
    .where(and(eq(job.machineId, machineId), eq(job.type, 'run_benchmark'), inArray(job.status, ['queued', 'running'])))
    .get();

interface Wanted {
  trigger: BenchmarkTrigger;
  /** In milliseconds since 1970, as everything in the parameters of a job. */
  until: number;
  notBefore?: number;
  isRepetition?: boolean;
}

export function queueBenchmark(
  transaction: Transaction,
  machineId: string,
  { notBefore, ...benchmark }: Wanted,
  settings: AccessSettings,
): JobStarted {
  const problem = findBenchmarkProblem(transaction, machineId, settings);
  if (problem) return { ok: false, problem };
  const access = findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER);
  if (!access?.hostKey) return { ok: false, problem: 'Fleet has no working login on this machine' };
  const parameters = {
    benchmark,
    accessId: access.id,
    fingerprint: fingerprintOf(access.hostKey),
    // Always there, so that other jobs of the machine go first while this one waits.
    notBefore: notBefore ?? Date.now(),
  };
  return { ok: true, jobId: queueJob(transaction, 'run_benchmark', machineId, parameters) };
}

/** **Benchmark now**. One that waits for its time or for another machine becomes this one. */
export const startBenchmark = (database: Database, machineId: string, { actor, settings }: JobOptions): JobStarted =>
  database.transaction(
    (transaction): JobStarted => {
      const benchmark = { trigger: 'manual' as const, until: Date.now() + longestWaitMilliseconds };
      const present = findBenchmarkJob(transaction, machineId);
      if (present?.status === 'running')
        return { ok: false, problem: 'A benchmark is already running on this machine' };
      const problem = present ? findBenchmarkProblem(transaction, machineId, settings) : null;
      if (problem) return { ok: false, problem };
      if (present) saveJobParameters(transaction, present.id, { benchmark, notBefore: Date.now() });
      const queued: JobStarted = present
        ? { ok: true, jobId: present.id }
        : queueBenchmark(transaction, machineId, benchmark, settings);
      if (queued.ok) recordJobEvent(transaction, 'run_benchmark', { machineId, actor });
      return queued;
    },
    { behavior: 'immediate' },
  );

/** For the schedule. Only a schedule that is on gives a run that nobody asked for. */
export function isScheduled(database: Reader, machineId: string) {
  return readSchedule(database, 'benchmark', machineId).enabled && isOnSchedule(database, machineId);
}

/** The first benchmark of a machine, some minutes after its setup. */
export function queueAfterSetup(transaction: Transaction, machineId: string, settings: AccessSettings) {
  if (!isScheduled(transaction, machineId) || findBenchmarkJob(transaction, machineId)) return;
  const notBefore = Date.now() + afterSetupMilliseconds;
  queueBenchmark(transaction, machineId, { trigger: 'setup', notBefore, until: notBefore + day }, settings);
}

/** After the first slow run: once more the next day, at the same quiet time as on the schedule. */
export const queueRepetition = (transaction: Transaction, machineId: string, settings: AccessSettings) =>
  queueNextNight(transaction, machineId, { settings, isRepetition: true });

/** Also for a run of the schedule whose turn did not come, because fewer machines wait on the next night. */
export function queueNextNight(
  transaction: Transaction,
  machineId: string,
  { settings, isRepetition }: { settings: AccessSettings; isRepetition: boolean },
) {
  if (!isScheduled(transaction, machineId)) return;
  const now = new Date();
  const timing = readSchedule(transaction, 'benchmark', machineId);
  const { notBefore, until } = findTimeNextDay(timing, machineId, now);
  // The schedule is skipped while this one waits. When it comes before the end of that night, this one takes its place.
  const planned = findPlannedRun(timing, machineId, now);
  const isInPlaceOfSchedule = planned !== null && planned.getTime() <= until;
  const benchmark = {
    trigger: 'schedule' as const,
    notBefore,
    until,
    isRepetition: isRepetition && !isInPlaceOfSchedule,
  };
  queueBenchmark(transaction, machineId, benchmark, settings);
}

/** Also the one that is due later in a window that is open already. */
function findPlannedRun(timing: Timing, machineId: string, now: Date) {
  const spread = spreadOf('benchmark', machineId);
  const dueNow = timing.windowStart === null ? null : findNextRun(timing, new Date(now.getTime() - day), spread);
  return dueNow && dueNow > now ? dueNow : findNextRun(timing, now, spread);
}

function findTimeNextDay({ windowStart, windowEnd }: Timing, machineId: string, now: Date) {
  const nextDay = now.getTime() + day;
  const withoutWindow = { notBefore: nextDay, until: nextDay + longestWaitMilliseconds };
  if (windowStart === null) return withoutWindow;
  const daily: Timing = {
    intervalSeconds: null,
    cronExpression: toCronExpression({ every: 'day' }, windowStart),
    windowStart,
    windowEnd,
  };
  const timezone = getTimezone();
  const startOfNextDay = endOfDay(dayOf(now, timezone), timezone);
  // A moment earlier, because a window can begin at midnight.
  const at = findNextRun(daily, new Date(startOfNextDay.getTime() - 1), spreadOf('benchmark', machineId));
  const end = at && findOpenWindowEnd(daily, at);
  return at && end ? { notBefore: at.getTime(), until: end.getTime() } : withoutWindow;
}
