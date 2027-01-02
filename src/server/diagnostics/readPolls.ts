import { and, asc, eq, gte, inArray, lte, max, sql, sum } from 'drizzle-orm';
import {
  diagnosticPeriods,
  fleetTaskKeys,
  isPoll,
  type DiagnosticPeriod,
  type DurationBuckets,
  type PollPoints,
  type PollPointsRequest,
  type PollState,
} from '../../shared';
import type { Database } from '../database/connection';
import { pollHour } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { addBuckets, describeBuckets } from './durationBuckets';
import { dayMilliseconds, partMilliseconds, readTimeAxis } from './timeAxis';

const hourMilliseconds = 3_600_000;

interface PollSums {
  work: string;
  runs: number;
  succeededRuns: number;
  failedRuns: number;
  succeededTime: number;
  failedTime: number;
  slowestSucceeded: number;
  slowestFailed: number;
  succeededBuckets: DurationBuckets;
  failedBuckets: DurationBuckets;
  lastAt: number;
  lastState: PollState;
}

/** The hours that began within the period, and none from a clock that was ahead. What an older or newer version left has no title. */
const isOfPeriod = (period: DiagnosticPeriod, now: number) =>
  and(
    gte(pollHour.hour, new Date(now - diagnosticPeriods[period] * dayMilliseconds)),
    lte(pollHour.hour, new Date(now)),
    inArray(pollHour.taskKey, fleetTaskKeys.filter(isPoll)),
  );

/** One for each poll that ran. */
export function readPollSums(
  database: Database,
  { period, work }: { period: DiagnosticPeriod; work: string | null },
  now = Date.now(),
): PollSums[] {
  const where = and(isOfPeriod(period, now), work === null ? undefined : eq(pollHour.taskKey, work));
  // With `max` and no other such function, SQLite takes the other columns from the row that has it.
  const lasts = new Map(
    database
      .select({ work: pollHour.taskKey, lastState: pollHour.lastState, lastAt: max(pollHour.lastAt) })
      .from(pollHour)
      .where(where)
      .groupBy(pollHour.taskKey)
      .all()
      .map((last) => [last.work, last]),
  );
  const add = (column: Parameters<typeof sum>[0]) => sum(column).mapWith(Number);
  // They are JSON already. To let SQLite read and write them again takes four times as long.
  const listBuckets = (column: typeof pollHour.succeededBuckets | typeof pollHour.failedBuckets) =>
    sql<string>`'[' || group_concat(${column}) || ']'`;
  return database
    .select({
      work: pollHour.taskKey,
      runs: add(pollHour.runs),
      succeededRuns: add(pollHour.succeededRuns),
      failedRuns: add(pollHour.failedRuns),
      succeededTime: add(pollHour.succeededTime),
      failedTime: add(pollHour.failedTime),
      slowestSucceeded: max(pollHour.slowestSucceeded),
      slowestFailed: max(pollHour.slowestFailed),
      succeededBuckets: listBuckets(pollHour.succeededBuckets),
      failedBuckets: listBuckets(pollHour.failedBuckets),
    })
    .from(pollHour)
    .where(where)
    .groupBy(pollHour.taskKey)
    .all()
    .map((sums) => ({
      ...sums,
      slowestSucceeded: sums.slowestSucceeded ?? 0,
      slowestFailed: sums.slowestFailed ?? 0,
      succeededBuckets: addBuckets(...(JSON.parse(sums.succeededBuckets) as DurationBuckets[])),
      failedBuckets: addBuckets(...(JSON.parse(sums.failedBuckets) as DurationBuckets[])),
      lastAt: lasts.get(sums.work)?.lastAt?.getTime() ?? 0,
      lastState: lasts.get(sums.work)?.lastState ?? 'succeeded',
    }));
}

/** Null when they were counted in all of the period. */
export function findPollsCountedSince(database: Database, period: DiagnosticPeriod, now = Date.now()): string | null {
  const first = database
    .select({ hour: pollHour.hour, createdAt: pollHour.createdAt })
    .from(pollHour)
    .orderBy(asc(pollHour.hour))
    .limit(1)
    .get();
  const since = now - diagnosticPeriods[period] * dayMilliseconds;
  if (first && first.hour.getTime() < since + hourMilliseconds) return null;
  return formatMoment(first?.createdAt ?? new Date(now));
}

/** The runs of one poll over time. No part is shorter than an hour, because less is not known. */
export function readPollPoints(database: Database, { period, work }: PollPointsRequest, now = Date.now()): PollPoints {
  const part = Math.max(hourMilliseconds, partMilliseconds[period]);
  const hours = database
    .select()
    .from(pollHour)
    .where(and(isOfPeriod(period, now), eq(pollHour.taskKey, work)))
    .orderBy(asc(pollHour.hour))
    .all();
  const axis = readTimeAxis(period, now);
  const parts = new Map<number, typeof hours>();
  for (const one of hours) {
    const begin = Math.floor(one.hour.getTime() / part) * part;
    parts.set(begin, [...(parts.get(begin) ?? []), one]);
  }
  return {
    axis,
    parts: [...parts].map(([begin, group]) => {
      const add = (read: (one: (typeof hours)[number]) => number) => group.reduce((total, one) => total + read(one), 0);
      const slowest = (read: (one: (typeof hours)[number]) => number) => Math.max(...group.map(read));
      const succeeded = addBuckets(...group.map(({ succeededBuckets }) => succeededBuckets));
      const spread = describeBuckets(
        succeeded,
        slowest(({ slowestSucceeded }) => slowestSucceeded),
      );
      const failed = add(({ failedRuns }) => failedRuns);
      return {
        begin: Math.max(begin, axis.since),
        end: Math.min(begin + part, axis.until),
        text: formatMoment(new Date(begin)),
        runs: add(({ runs }) => runs),
        failed,
        median: spread?.median ?? null,
        slowestSucceeded: spread?.slowest ?? null,
        slowestFailed: failed > 0 ? slowest(({ slowestFailed }) => slowestFailed) : null,
      };
    }),
    partMilliseconds: part,
  };
}
