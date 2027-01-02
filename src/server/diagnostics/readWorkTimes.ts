import { sql } from 'drizzle-orm';
import type { GraphRequest, Spread, TimeSpent, WorkTimes } from '../../shared';
import type { Database } from '../database/connection';
import { describeBuckets } from './durationBuckets';
import { listOf, nothingListed, parseList } from './lists';
import { describeView, measuredStates, titleOf } from './readDiagnostics';
import { findPollsCountedSince, readPollSums } from './readPolls';
import { describeSpread } from './spread';

const mostKinds = 10;

/** Null for a run that did not come to its own end. */
export const measuredDuration = ({ state, startedAt, finishedAt }: ReturnType<typeof describeView>) =>
  sql`iif(${state} in ${[...measuredStates]}, max(0, ${finishedAt} - ${startedAt}), null)`;

interface Kind {
  view: 'tasks' | 'jobs';
  work: string;
  title: string;
  spent: TimeSpent;
  /** Of the runs that succeeded. Null without any. */
  spread: Spread | null;
  isApproximate: boolean;
  pausedRuns: number;
}

/** Which kinds of work take the most time, and which take long each time, for all machines together. */
export function readWorkTimes(database: Database, { period }: GraphRequest): WorkTimes {
  const kinds = [
    ...readKinds(database, 'tasks', period),
    ...readPollKinds(database, period),
    ...readKinds(database, 'jobs', period),
  ];
  const totals = kinds
    .filter(({ spent }) => spent.runs > 0)
    .map(({ view, work, title, spent }) => ({ view, work, title, ...spent }))
    .toSorted((first, second) => totalOf(second) - totalOf(first) || first.title.localeCompare(second.title));
  const typical = kinds
    .flatMap(({ view, work, title, spread, isApproximate, spent: { runs, failedRuns } }) => {
      if (!spread) return [];
      const { median, percentile95 } = spread;
      return [{ view, work, title, median, percentile95, runs: runs - failedRuns, isApproximate }];
    })
    .toSorted(
      (first, second) =>
        second.median - first.median ||
        second.percentile95 - first.percentile95 ||
        first.title.localeCompare(second.title),
    );
  const left = totals.slice(mostKinds);
  return {
    totals: totals.slice(0, mostKinds),
    rest: left.length > 0 ? { kinds: left.length, ...addUp(left) } : null,
    typical: typical.slice(0, mostKinds),
    fasterKinds: Math.max(0, typical.length - mostKinds),
    paused: kinds
      .filter(({ pausedRuns }) => pausedRuns > 0)
      .map(({ title, pausedRuns }) => ({ title, runs: pausedRuns })),
    pollsCountedSince: findPollsCountedSince(database, period),
  };
}

const totalOf = ({ succeededTime, failedTime }: TimeSpent) => succeededTime + failedTime;

const addUp = (kinds: readonly TimeSpent[]): TimeSpent => {
  const sum = (read: (kind: TimeSpent) => number) => kinds.reduce((total, kind) => total + read(kind), 0);
  return {
    runs: sum(({ runs }) => runs),
    failedRuns: sum(({ failedRuns }) => failedRuns),
    succeededTime: sum(({ succeededTime }) => succeededTime),
    failedTime: sum(({ failedTime }) => failedTime),
  };
};

/** Counts the same runs as the table of the page. */
function readKinds(database: Database, name: Kind['view'], period: GraphRequest['period']): Kind[] {
  const view = describeView(database, { view: name, period, machine: null, work: null });
  return database
    .select({
      work: view.work,
      durations: listOf(measuredDuration(view)),
      failures: listOf(sql`${view.state} = 'failed'`),
      pauses: name === 'tasks' ? nothingListed : listOf(view.hasPaused),
    })
    .from(view.from)
    .where(view.where)
    .groupBy(view.work)
    .all()
    .map(({ work, ...lists }) => {
      const failures = parseList<number>(lists.failures);
      const pauses = parseList<number>(lists.pauses);
      const spent: TimeSpent = { runs: 0, failedRuns: 0, succeededTime: 0, failedTime: 0 };
      const succeeded: number[] = [];
      let pausedRuns = 0;
      for (const [index, duration] of parseList<number | null>(lists.durations).entries()) {
        if (pauses[index]) {
          pausedRuns += 1;
          continue;
        }
        if (duration === null) continue;
        spent.runs += 1;
        if (failures[index]) {
          spent.failedRuns += 1;
          spent.failedTime += duration;
        } else {
          spent.succeededTime += duration;
          succeeded.push(duration);
        }
      }
      const title = titleOf(name, work, null);
      return { view: name, work, title, spent, pausedRuns, spread: describeSpread(succeeded), isApproximate: false };
    });
}

const readPollKinds = (database: Database, period: GraphRequest['period']): Kind[] =>
  readPollSums(database, { period, work: null }).map(
    ({ work, succeededRuns, failedRuns, succeededTime, failedTime, succeededBuckets, slowestSucceeded }) => ({
      view: 'tasks',
      work,
      title: titleOf('tasks', work, null),
      spent: { runs: succeededRuns + failedRuns, failedRuns, succeededTime, failedTime },
      spread: describeBuckets(succeededBuckets, slowestSucceeded),
      isApproximate: true,
      pausedRuns: 0,
    }),
  );
