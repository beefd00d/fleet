import { and, eq } from 'drizzle-orm';
import type { PollState, TaskKey } from '../../shared';
import type { Database } from '../database/connection';
import { pollHour } from '../database/schema';
import { addBuckets, bucketOf } from '../diagnostics/durationBuckets';

const hourMilliseconds = 3_600_000;

export type PollHour = Omit<typeof pollHour.$inferSelect, 'id' | 'createdAt' | 'updatedAt'>;

interface PollRun {
  taskKey: TaskKey;
  startedAt: Date;
  /** In milliseconds. */
  duration: number;
  state: PollState;
}

/** The hour of a single run. It belongs to the one in which it started, also when it ended in the next. */
export function describePollRun({ taskKey, startedAt, duration, state }: PollRun): PollHour {
  const hasSucceeded = state === 'succeeded';
  const hasFailed = state === 'failed';
  const buckets = { [bucketOf(duration)]: 1 };
  return {
    taskKey,
    hour: new Date(Math.floor(startedAt.getTime() / hourMilliseconds) * hourMilliseconds),
    runs: 1,
    succeededRuns: hasSucceeded ? 1 : 0,
    failedRuns: hasFailed ? 1 : 0,
    succeededTime: hasSucceeded ? duration : 0,
    failedTime: hasFailed ? duration : 0,
    slowestSucceeded: hasSucceeded ? duration : 0,
    slowestFailed: hasFailed ? duration : 0,
    succeededBuckets: hasSucceeded ? buckets : {},
    failedBuckets: hasFailed ? buckets : {},
    lastAt: startedAt,
    lastState: state,
  };
}

/** Of the same task and hour. */
export function addPollHours(first: PollHour, second: PollHour): PollHour {
  const last = second.lastAt >= first.lastAt ? second : first;
  return {
    taskKey: first.taskKey,
    hour: first.hour,
    runs: first.runs + second.runs,
    succeededRuns: first.succeededRuns + second.succeededRuns,
    failedRuns: first.failedRuns + second.failedRuns,
    succeededTime: first.succeededTime + second.succeededTime,
    failedTime: first.failedTime + second.failedTime,
    slowestSucceeded: Math.max(first.slowestSucceeded, second.slowestSucceeded),
    slowestFailed: Math.max(first.slowestFailed, second.slowestFailed),
    succeededBuckets: addBuckets(first.succeededBuckets, second.succeededBuckets),
    failedBuckets: addBuckets(first.failedBuckets, second.failedBuckets),
    lastAt: last.lastAt,
    lastState: last.lastState,
  };
}

/** Adds them to what the table has of the same hours, all or none. */
export const savePollHours = (database: Database, hours: readonly PollHour[]) =>
  database.transaction(
    (transaction) => {
      for (const added of hours) {
        const isSame = and(eq(pollHour.taskKey, added.taskKey), eq(pollHour.hour, added.hour));
        const saved = transaction.select().from(pollHour).where(isSame).get();
        if (saved) transaction.update(pollHour).set(addPollHours(saved, added)).where(isSame).run();
        else transaction.insert(pollHour).values(added).run();
      }
    },
    { behavior: 'immediate' },
  );
