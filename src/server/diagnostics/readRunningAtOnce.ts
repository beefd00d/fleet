import { and, asc, count, desc, gt, gte, inArray, isNotNull, isNull, like, or, sql, type SQL } from 'drizzle-orm';
import { machineTaskKeys, type GraphRequest, type RunningAtOnce, type RunningGroup, type TimeAxis } from '../../shared';
import type { Database } from '../database/connection';
import { event, job, scheduleRun } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { limitsChangedMessage, readWorkLimits } from '../workLimits';
import { listOf, parseList } from './lists';
import { describeView, hasJobPaused } from './readDiagnostics';
import { partMilliseconds, readTimeAxis } from './timeAxis';

/** The worker looks every second, so less is no wait. It does not keep a shorter one of a task either: see `waits.ts` there. */
const shortestWaitMilliseconds = 3000;

/** From a beginning up to an end, which no longer counts, in milliseconds since 1970. */
export interface Spans {
  begins: readonly number[];
  ends: readonly number[];
}

/**
 * How many spans overlap. An average of a part would hide that a limit was reached for a moment, so each part has the highest number. What
 * begins when something else ends takes its place and does not run beside it. One without a length counts as the shortest one.
 */
export function countAtOnce(
  { begins, ends }: Spans,
  { since, until, part, limit }: Pick<TimeAxis, 'since' | 'until'> & { part: number; limit: number },
) {
  // One list for each and no pairs, because there can be a quarter of a million.
  const sortedBegins = new Float64Array(begins.length);
  const sortedEnds = new Float64Array(begins.length);
  let inside = 0;
  for (const [index, begin] of begins.entries()) {
    const end = Math.max(ends[index] ?? begin, begin + 1);
    if (end <= since || begin >= until) continue;
    sortedBegins[inside] = Math.max(begin, since);
    sortedEnds[inside] = Math.min(end, until);
    inside += 1;
  }
  sortedBegins.subarray(0, inside).sort();
  sortedEnds.subarray(0, inside).sort();
  const nextOf = (moments: Float64Array, index: number) => (index < inside ? (moments[index] ?? Infinity) : Infinity);
  const firstPart = Math.floor(since / part);
  const partOf = (moment: number) => Math.floor(moment / part) - firstPart;
  const highestOfParts = Array.from({ length: partOf(until - 1) + 1 }, () => 0);
  const sumsOfParts = highestOfParts.map(() => 0);
  let [begun, ended, highest, timeAtLimit] = [0, 0, 0, 0];
  while (ended < inside) {
    const moment = Math.min(nextOf(sortedBegins, begun), nextOf(sortedEnds, ended));
    while (nextOf(sortedEnds, ended) === moment) ended += 1;
    while (nextOf(sortedBegins, begun) === moment) begun += 1;
    const atOnce = begun - ended;
    if (atOnce === 0) continue;
    const next = Math.min(nextOf(sortedBegins, begun), nextOf(sortedEnds, ended));
    for (let index = partOf(moment); index <= partOf(next - 1); index += 1) {
      highestOfParts[index] = Math.max(highestOfParts[index] ?? 0, atOnce);
      const begin = (firstPart + index) * part;
      const overlap = Math.min(next, begin + part) - Math.max(moment, begin);
      sumsOfParts[index] = (sumsOfParts[index] ?? 0) + atOnce * overlap;
    }
    highest = Math.max(highest, atOnce);
    if (atOnce >= limit) timeAtLimit += next - moment;
  }
  const meanOfParts = sumsOfParts.map((sum, index) => {
    const begin = (firstPart + index) * part;
    return sum / (Math.min(begin + part, until) - Math.max(begin, since));
  });
  return { highestOfParts, meanOfParts, highest, timeAtLimit };
}

/** How much ran and waited at once, for each of the two limits. Tasks of Fleet itself count against none. */
export function readRunningAtOnce(database: Database, { period }: GraphRequest, now = Date.now()): RunningAtOnce {
  const axis = readTimeAxis(period, now);
  const { since, until } = axis;
  const part = partMilliseconds[period];
  const begins: number[] = [];
  for (let at = Math.floor(since / part) * part; at < until; at += part) begins.push(Math.max(at, since));
  const limits = readWorkLimits(database);
  const recordedSince = findFirstRecord(database);

  const limitsChange = database
    .select({ at: event.createdAt })
    .from(event)
    .where(and(gte(event.createdAt, new Date(since)), like(event.message, `${limitsChangedMessage}%`)))
    .orderBy(desc(event.createdAt))
    .limit(1)
    .get();
  // What ran before says nothing about the limit of now. A change of this moment leaves no time at all.
  const judgedSince = Math.min(Math.max(since, recordedSince ?? since, limitsChange?.at.getTime() ?? since), until - 1);

  const describe = (
    limit: number,
    { running, waiting, waitingSince }: { running: Spans; waiting: Spans; waitingSince: number },
  ): RunningGroup => {
    const ran = countAtOnce(running, { since, until, part, limit });
    const waited = countAtOnce(waiting, { since, until, part, limit: Infinity });
    const { timeAtLimit } = limitsChange ? countAtOnce(running, { since: judgedSince, until, part, limit }) : ran;
    // Nothing is known about a part that ended before the first record, which is not the same as zero.
    const hideBefore = (numbers: number[], first: number | null) =>
      numbers.map((number, index) => ((begins[index + 1] ?? until) <= (first ?? Infinity) ? null : number));
    const waitsKnownFrom = Math.max(waitingSince, recordedSince ?? Infinity);
    const isLater = Number.isFinite(waitingSince) && waitingSince > since;
    return {
      limit,
      running: hideBefore(ran.highestOfParts, recordedSince),
      waiting: hideBefore(waited.highestOfParts, waitsKnownFrom),
      meanRunning: hideBefore(ran.meanOfParts, recordedSince),
      meanWaiting: hideBefore(waited.meanOfParts, waitsKnownFrom),
      highestRunning: ran.highest,
      highestWaiting: waited.highest,
      timeAtLimit,
      shareAtLimit: timeAtLimit / (until - judgedSince),
      waitingKnownSince: isLater ? formatMoment(new Date(waitingSince)) : null,
    };
  };
  return {
    axis,
    parts: begins.map((at) => ({ at, text: formatMoment(new Date(at)) })),
    partMilliseconds: part,
    machines: describe(limits.machinesAtOnce, readTasksOnMachines(database, since, now)),
    jobs: describe(limits.jobsAtOnce, readJobs(database, since, now)),
    pausedJobs: countPausedJobs(database, since, now),
    recordedSince: recordedSince !== null && recordedSince > since ? formatMoment(new Date(recordedSince)) : null,
    limitsChanged: limitsChange ? formatMoment(limitsChange.at) : null,
  };
}

function findFirstRecord(database: Database): number | null {
  const firstRun = database
    .select({ at: scheduleRun.startedAt })
    .from(scheduleRun)
    .where(isNotNull(scheduleRun.startedAt))
    .orderBy(asc(scheduleRun.startedAt))
    .limit(1)
    .get();
  const firstJob = database.select({ at: job.createdAt }).from(job).orderBy(asc(job.createdAt)).limit(1).get();
  const moments = [firstRun?.at, firstJob?.at].flatMap((at) => (at ? [at.getTime()] : []));
  return moments.length > 0 ? Math.min(...moments) : null;
}

/** When the worker was killed during a run, its end is the next start, and nothing tells this from a stop in good order. So only the start is sure. */
const endOf = (isCutOff: ReturnType<typeof sql>, columns: typeof scheduleRun | typeof job, now: number) =>
  sql`case when ${isCutOff} then ${columns.startedAt} else coalesce(${columns.finishedAt}, ${now}) end`;

/** Includes what began before the period and still ran in it. `waitingSince` is zero unless an older version left runs without their wait. */
function readTasksOnMachines(database: Database, since: number, now: number) {
  const { timings } = scheduleRun;
  const waitedForPlace = sql`${timings} ->> '$.waits.limit'`;
  // Most runs started on time, and to compare two columns takes much less time than to parse.
  const hasWaited = sql`${scheduleRun.startedAt} - ${scheduleRun.dueAt} >= ${shortestWaitMilliseconds} and ${waitedForPlace} > 0`;
  // Only the sum is kept and not when it was. With other reasons too, the wait for a place can have been earlier. The page says so.
  const waitBegin = sql`${scheduleRun.startedAt} - ${waitedForPlace}`;
  const isCutOff = sql`${scheduleRun.result} = 'failed' and ${timings} ->> '$.isCutOff' is not null`;
  const lists = database
    .select({
      begins: listOf(scheduleRun.startedAt),
      ends: listOf(endOf(isCutOff, scheduleRun, now)),
      waitBegins: sql<string>`${listOf(waitBegin)} filter (where ${hasWaited})`,
      waitEnds: sql<string>`${listOf(scheduleRun.startedAt)} filter (where ${hasWaited})`,
    })
    .from(scheduleRun)
    .where(
      and(
        // Also so that SQLite finds all of it in `schedule_run_times_index`.
        inArray(scheduleRun.taskKey, machineTaskKeys),
        gt(scheduleRun.startedAt, new Date(0)),
        sql`coalesce(${scheduleRun.finishedAt}, ${now}) > ${since}`,
      ),
    )
    .get();
  const readFirst = (where: SQL | undefined) =>
    database
      .select({ at: scheduleRun.startedAt, hasWait: sql<number>`${timings} ->> '$.waited' is not null` })
      .from(scheduleRun)
      .where(and(isNotNull(scheduleRun.startedAt), where))
      .orderBy(asc(scheduleRun.startedAt))
      .limit(1)
      .get();
  const isKnownForAll = readFirst(undefined)?.hasWait !== 0;
  const firstWait = isKnownForAll ? undefined : readFirst(sql`${timings} ->> '$.waited' is not null`);
  return {
    running: { begins: parseList<number>(lists?.begins), ends: parseList<number>(lists?.ends) },
    waiting: { begins: parseList<number>(lists?.waitBegins), ends: parseList<number>(lists?.waitEnds) },
    waitingSince: isKnownForAll ? 0 : (firstWait?.at?.getTime() ?? Infinity),
  };
}

const isJobOfPeriod = (since: number, now: number) => sql`coalesce(${job.finishedAt}, ${now}) > ${since}`;

const countPausedJobs = (database: Database, since: number, now: number) =>
  database
    .select({ count: count() })
    .from(job)
    .where(and(hasJobPaused, isNotNull(job.startedAt), isJobOfPeriod(since, now)))
    .get()?.count ?? 0;

/** Without the jobs that paused. */
function readJobs(database: Database, since: number, now: number) {
  const view = describeView(database, { view: 'jobs', period: 'day', machine: null, work: null });
  // Before that it is the time of an earlier try.
  const hasBegun = or(isNull(job.queuedAt), sql`${job.startedAt} >= ${job.queuedAt}`);
  const isOfPeriod = and(sql`not ${hasJobPaused}`, isJobOfPeriod(since, now));
  const ran = database
    .select({
      begins: listOf(job.startedAt),
      ends: listOf(endOf(sql`${view.state} = 'interrupted'`, job, now)),
    })
    .from(job)
    .where(and(isOfPeriod, isNotNull(job.startedAt), hasBegun))
    .get();
  const waitEnd = sql`case when ${job.startedAt} >= ${job.queuedAt} then ${job.startedAt} else coalesce(${job.finishedAt}, ${now}) end`;
  const waited = database
    .select({ begins: listOf(job.queuedAt), ends: listOf(waitEnd) })
    .from(job)
    .where(and(isOfPeriod, sql`${waitEnd} - ${job.queuedAt} >= ${shortestWaitMilliseconds}`))
    .get();
  const isKnownForAll = !database.select({ id: job.id }).from(job).where(isNull(job.queuedAt)).limit(1).get();
  const firstWait = database
    .select({ at: job.queuedAt })
    .from(job)
    .where(isNotNull(job.queuedAt))
    .orderBy(asc(job.queuedAt))
    .limit(1)
    .get();
  return {
    running: { begins: parseList<number>(ran?.begins), ends: parseList<number>(ran?.ends) },
    waiting: { begins: parseList<number>(waited?.begins), ends: parseList<number>(waited?.ends) },
    waitingSince: isKnownForAll ? 0 : (firstWait?.at?.getTime() ?? Infinity),
  };
}
