import { eq, sql } from 'drizzle-orm';
import type { RunPoints, RunPointsRequest } from '../../shared';
import type { Database } from '../database/connection';
import { job, jobStep } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { describeView, measuredStates, readMachineNames, unnamed } from './readDiagnostics';
import { listOf, parseList } from './readWorkTimes';
import { partMilliseconds, readTimeAxis } from './timeAxis';

/** More points than this cannot be told apart. */
export const mostPoints = 500;

interface Value {
  at: number;
  value: number;
  machineId: string | null;
}

/** The highest of each part of the period, when there are too many to show all. */
function keepHighest<Kept extends Value>(values: Kept[], part: number | null): Kept[] {
  if (part === null) return values;
  const highest = new Map<number, Kept>();
  for (const value of values) {
    const key = Math.floor(value.at / part);
    if (value.value > (highest.get(key)?.value ?? -1)) highest.set(key, value);
  }
  return [...highest.values()];
}

/** The runs of one row of the table over time. */
export function readRunPoints(database: Database, request: RunPointsRequest, now = Date.now()): RunPoints {
  const view = describeView(database, request);
  const duration = sql`iif(${view.state} in ${[...measuredStates]}, max(0, ${view.finishedAt} - ${view.startedAt}), null)`;
  const fields = {
    moments: listOf(view.startedAt),
    machines: listOf(view.machineId),
    durations: listOf(duration),
    failures: listOf(sql`${view.state} = 'failed'`),
    waits: listOf(view.waited),
    hasPauses: sql<number | null>`max(${view.hasPaused})`,
  };
  const lists = (
    view.from === jobStep
      ? database.select(fields).from(jobStep).innerJoin(job, eq(jobStep.jobId, job.id))
      : database.select(fields).from(view.from)
  )
    .where(view.where)
    .get();
  const machines = parseList<string | null>(lists?.machines);
  const durations = parseList<number | null>(lists?.durations);
  const failures = parseList<number>(lists?.failures);
  const waited = parseList<number | null>(lists?.waits);
  const runs: Value[] = [];
  const failedRuns: Value[] = [];
  const waits: Value[] = [];
  for (const [index, at] of parseList<number>(lists?.moments).entries()) {
    const machineId = machines[index] ?? null;
    const took = durations[index] ?? null;
    const wait = waited[index] ?? null;
    if (took !== null) (failures[index] ? failedRuns : runs).push({ at, value: took, machineId });
    if (wait !== null) waits.push({ at, value: wait, machineId });
  }
  const measured = runs.length + failedRuns.length;
  const part = Math.max(measured, waits.length) > mostPoints ? partMilliseconds[request.period] : null;

  const names = readMachineNames(database);
  const describe = ({ at, machineId }: Value) => ({
    at,
    text: formatMoment(new Date(at)),
    machineName: machineId && (names.get(machineId) ?? unnamed),
  });
  const byTime = (first: { at: number }, second: { at: number }) => first.at - second.at;
  return {
    axis: readTimeAxis(request.period, now),
    points: [
      ...keepHighest(runs, part).map((run) => ({ ...describe(run), duration: run.value, hasFailed: false })),
      ...keepHighest(failedRuns, part).map((run) => ({ ...describe(run), duration: run.value, hasFailed: true })),
    ].toSorted(byTime),
    waits: keepHighest(waits, part)
      .map((wait) => ({ ...describe(wait), waited: wait.value }))
      .toSorted(byTime),
    measured,
    failed: failedRuns.length,
    partMilliseconds: part,
    hasPauses: Boolean(lists?.hasPauses),
  };
}
