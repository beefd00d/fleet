import { sql, type SQLWrapper } from 'drizzle-orm';
import type { GraphRequest, TimeSpent, WorkTimes } from '../../shared';
import type { Database } from '../database/connection';
import { describeView, measuredStates, titleOf } from './readDiagnostics';
import { describeSpread } from './spread';

const mostKinds = 10;

/**
 * All values of a column as one text. To hand over a quarter of a million rows one by one takes twice as long as to count them.
 * The lists of one query have the same order.
 */
export const listOf = (value: SQLWrapper) => sql<string>`json_group_array(${value})`;
export const parseList = <Value>(text: string | undefined) => JSON.parse(text ?? '[]') as Value[];

/** Null for a run that did not come to its own end. */
export const measuredDuration = ({ state, startedAt, finishedAt }: ReturnType<typeof describeView>) =>
  sql`iif(${state} in ${[...measuredStates]}, max(0, ${finishedAt} - ${startedAt}), null)`;

interface Kind {
  view: 'tasks' | 'jobs';
  work: string;
  title: string;
  spent: TimeSpent;
  succeeded: number[];
  pausedRuns: number;
}

/** Which kinds of work take the most time, and which take long each time, for all machines together. */
export function readWorkTimes(database: Database, { period }: GraphRequest): WorkTimes {
  const kinds = (['tasks', 'jobs'] as const).flatMap((view) => readKinds(database, view, period));
  const totals = kinds
    .filter(({ spent }) => spent.runs > 0)
    .map(({ view, work, title, spent }) => ({ view, work, title, ...spent }))
    .toSorted((first, second) => totalOf(second) - totalOf(first) || first.title.localeCompare(second.title));
  const typical = kinds
    .flatMap(({ view, work, title, succeeded }) => {
      const spread = describeSpread(succeeded);
      if (!spread) return [];
      return [{ view, work, title, median: spread.median, percentile95: spread.percentile95, runs: succeeded.length }];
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
  const lists = database
    .select({
      works: listOf(view.work),
      durations: listOf(measuredDuration(view)),
      failures: listOf(sql`${view.state} = 'failed'`),
      pauses: listOf(view.hasPaused),
    })
    .from(view.from)
    .where(view.where)
    .get();
  const durations = parseList<number | null>(lists?.durations);
  const failures = parseList<number>(lists?.failures);
  const pauses = parseList<number>(lists?.pauses);
  const kinds = new Map<string, Kind>();
  for (const [index, work] of parseList<string>(lists?.works).entries()) {
    let kind = kinds.get(work);
    if (!kind) {
      const spent = { runs: 0, failedRuns: 0, succeededTime: 0, failedTime: 0 };
      kind = { view: name, work, title: titleOf(name, work, null), spent, succeeded: [], pausedRuns: 0 };
      kinds.set(work, kind);
    }
    if (pauses[index]) {
      kind.pausedRuns += 1;
      continue;
    }
    const duration = durations[index] ?? null;
    if (duration === null) continue;
    kind.spent.runs += 1;
    if (failures[index]) {
      kind.spent.failedRuns += 1;
      kind.spent.failedTime += duration;
    } else {
      kind.spent.succeededTime += duration;
      kind.succeeded.push(duration);
    }
  }
  return [...kinds.values()];
}
