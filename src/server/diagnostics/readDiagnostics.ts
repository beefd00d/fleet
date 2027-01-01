import { and, count, desc, eq, exists, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  diagnosticPeriods,
  fleetItself,
  jobStepTitles,
  jobTitles,
  runsOnPage,
  taskDefinitions,
  waitReasons,
  type DiagnosticsRequest,
  type DiagnosticsRow,
  type DiagnosticsRun,
  type JobStepKey,
  type JobType,
  type RunsRequest,
  type RunTimings,
  type TaskKey,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { job, jobStep, machine, scheduleRun } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { interruptedNote } from '../jobs/claimJob';
import { addBuckets, describeBuckets } from './durationBuckets';
import { listOf, nothingListed, parseList } from './lists';
import { readPollSums } from './readPolls';
import { describeSpread } from './spread';
import { dayMilliseconds } from './timeAxis';

type State = DiagnosticsRow['lastState'];
export type Scope = Pick<DiagnosticsRequest, 'view' | 'period' | 'machine'> & {
  work: string | null;
  step?: string | null;
};

/**
 * A job that looks again later leaves its place to others meanwhile, for seconds or for hours, and only its first start and its end are kept.
 * So nobody can say how long it worked. Every benchmark has this mark, because it begins at a set time or after another one.
 */
export const hasJobPaused = sql<number>`(json_extract(${job.parameters}, '$.notBefore') is not null)`;

/** The same columns for each view, so that one function counts them and one lists them. Moments are in milliseconds. */
export function describeView(database: Reader, { view, period, machine: machineFilter, work, step }: Scope) {
  const since = new Date(Date.now() - diagnosticPeriods[period] * dayMilliseconds);
  const isMachine = (column: typeof job.machineId | typeof scheduleRun.machineId) => {
    if (machineFilter === null) return undefined;
    return machineFilter === fleetItself ? isNull(column) : eq(column, machineFilter);
  };
  if (view === 'tasks') {
    // As in `schedule_run_times_index`. With `json_extract`, which `json_group_array` does not take from an index, all rows would be read.
    const isCutOff = sql`${scheduleRun.timings} ->> '$.isCutOff' is not null`;
    return {
      work: scheduleRun.taskKey,
      step: sql<string | null>`null`,
      machineId: scheduleRun.machineId,
      state: sql<State>`case when ${scheduleRun.result} = 'failed' and ${isCutOff} then 'interrupted' else ${scheduleRun.result} end`,
      startedAt: scheduleRun.startedAt,
      finishedAt: scheduleRun.finishedAt,
      waited: sql<number | null>`${scheduleRun.timings} ->> '$.waited'`,
      hasPaused: sql<number>`0`,
      from: scheduleRun,
      where: and(
        gte(scheduleRun.startedAt, since),
        isMachine(scheduleRun.machineId),
        // What an older or newer version left has no title.
        inArray(scheduleRun.taskKey, Object.keys(taskDefinitions)),
        work === null ? undefined : eq(scheduleRun.taskKey, work),
      ),
    };
  }
  const failedStep = alias(jobStep, 'failed_step');
  // The text of an error comes after the output in the row, which can be long. All else is in an index, so only the rows of steps that
  // failed are read.
  const isInterrupted = (isSameStep?: SQL) =>
    exists(
      database
        .select({ id: failedStep.id })
        .from(failedStep)
        .where(
          and(
            eq(failedStep.jobId, job.id),
            isSameStep,
            eq(failedStep.status, 'failed'),
            eq(failedStep.error, interruptedNote),
          ),
        ),
    );
  const jobsWhere = and(
    isMachine(job.machineId),
    inArray(job.type, Object.keys(jobTitles)),
    work === null ? undefined : eq(job.type, work),
  );
  if (view === 'jobs') {
    return {
      work: job.type,
      step: sql<string | null>`null`,
      machineId: job.machineId,
      // One that looks again later is in the queue, and has started long ago.
      state: sql<State>`case when ${job.status} = 'queued' then 'running'
        when ${job.status} = 'failed' and ${isInterrupted()} then 'interrupted' else ${job.status} end`,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      waited: sql<number | null>`${job.startedAt} - ${job.queuedAt}`,
      hasPaused: hasJobPaused,
      from: job,
      where: and(
        gte(job.startedAt, since),
        sql`(${job.queuedAt} is null or ${job.startedAt} >= ${job.queuedAt})`,
        jobsWhere,
      ),
    };
  }
  return {
    work: job.type,
    step: jobStep.key,
    machineId: job.machineId,
    state: sql<State>`case when ${jobStep.status} = 'pending' then 'running'
      when ${jobStep.status} = 'failed' and ${isInterrupted(eq(failedStep.key, jobStep.key))} then 'interrupted' else ${jobStep.status} end`,
    startedAt: jobStep.startedAt,
    finishedAt: jobStep.finishedAt,
    // The steps follow each other at once, so there is nothing to tell.
    waited: sql<number | null>`null`,
    // The only step of such a job that never looks again.
    hasPaused: sql<number>`(${hasJobPaused} and ${jobStep.key} <> ${'change_records' satisfies JobStepKey})`,
    from: jobStep,
    where: and(gte(jobStep.startedAt, since), step ? eq(jobStep.key, step) : undefined, jobsWhere),
  };
}

export const titleOf = (view: Scope['view'], work: string, step: string | null) => {
  if (view === 'tasks') return taskDefinitions[work as TaskKey].title;
  if (step === null) return jobTitles[work as JobType];
  return step in jobStepTitles ? jobStepTitles[step as JobStepKey] : step;
};

interface Group {
  work: string;
  step: string | null;
  machineId: string | null;
  runs: number;
  failed: number;
  durations: number[];
  totalTime: number | null;
  waits: number[];
  lastAt: number;
  lastState: State;
}

/** Only of what came to its own end. A skipped run did not do its work, and one that was cut off ended with Fleet. */
export const measuredStates: readonly State[] = ['succeeded', 'failed'];

/** The runs of one kind of work, each column as `listOf` hands it over. */
type RunLists = [
  work: string,
  steps: string,
  machines: string,
  states: string,
  starts: string,
  ends: string,
  waits: string,
  pauses: string,
];

/** One group for each step and machine in the lists. */
function groupRuns([
  work,
  stepList,
  machineList,
  stateList,
  startList,
  endList,
  waitList,
  pauseList,
]: RunLists): Group[] {
  const steps = parseList<string>(stepList);
  const machines = parseList<string | null>(machineList);
  const states = parseList<State>(stateList);
  const ends = parseList<number | null>(endList);
  const waits = parseList<number | null>(waitList);
  const pauses = parseList<number>(pauseList);
  const groups = new Map<string | null, Group>();
  for (const [index, startedAt] of parseList<number>(startList).entries()) {
    const step = steps[index] ?? null;
    const machineId = machines[index] ?? null;
    const state = states[index] ?? 'running';
    const finishedAt = ends[index] ?? null;
    const waited = waits[index] ?? null;
    // To join texts for each of a quarter of a million runs takes longer than all else here.
    const id = step !== null && machineId !== null ? `${step} ${machineId}` : (step ?? machineId);
    let group = groups.get(id);
    if (!group) {
      const empty = { runs: 0, failed: 0, durations: [], totalTime: null, waits: [] };
      group = { work, step, machineId, ...empty, lastAt: 0, lastState: state };
      groups.set(id, group);
    }
    group.runs += 1;
    if (state === 'failed') group.failed += 1;
    if (finishedAt !== null && measuredStates.includes(state)) {
      const duration = Math.max(0, finishedAt - startedAt);
      group.durations.push(duration);
      if (!pauses[index]) group.totalTime = (group.totalTime ?? 0) + duration;
    }
    if (waited !== null) group.waits.push(waited);
    if (startedAt >= group.lastAt) {
      group.lastAt = startedAt;
      group.lastState = state;
    }
  }
  return [...groups.values()];
}

/** One row for each task, type of job or step, and for each machine when that is asked for. */
export function readDiagnostics(database: Database, request: DiagnosticsRequest): DiagnosticsRow[] {
  const view = describeView(database, request);
  const isStep = view.from === jobStep;
  // In the order of `RunLists`.
  const fields = {
    work: view.work,
    steps: isStep ? listOf(view.step) : nothingListed,
    machines: request.perMachine ? listOf(view.machineId) : nothingListed,
    states: listOf(view.state),
    starts: listOf(view.startedAt),
    ends: listOf(view.finishedAt),
    waits: isStep ? nothingListed : listOf(view.waited),
    pauses: request.view === 'tasks' ? nothingListed : listOf(view.hasPaused),
  };
  const query = (
    isStep
      ? database.select(fields).from(jobStep).innerJoin(job, eq(jobStep.jobId, job.id))
      : database.select(fields).from(view.from)
  )
    .where(view.where)
    .groupBy(view.work);
  const { sql: text, params } = query.toSQL();
  const groups: Group[] = [];
  // One kind after the other, because the lists of all at once would take much memory.
  const kinds = database.$client
    .prepare<unknown[], RunLists>(text)
    .raw()
    .iterate(...params);
  for (const lists of kinds) groups.push(...groupRuns(lists));
  const names = readMachineNames(database);
  return [
    ...groups.map(({ work, step, machineId, durations, waits, ...group }) => ({
      id: `${work} ${step ?? ''} ${machineId ?? ''}`,
      work,
      step,
      title: titleOf(request.view, work, step),
      jobTitle: step === null ? null : jobTitles[work as JobType],
      machine: request.perMachine
        ? { id: machineId ?? fleetItself, name: machineId ? (names.get(machineId) ?? unnamed) : fleetName }
        : null,
      ...group,
      duration: describeSpread(durations),
      waiting: describeSpread(waits),
      lastText: formatMoment(new Date(group.lastAt)),
      isPoll: false,
    })),
    ...readPollRows(database, request),
  ];
}

/** All of them are tasks of Fleet itself. */
function readPollRows(database: Database, { view, period, work, perMachine, ...filter }: DiagnosticsRequest) {
  if (view !== 'tasks' || (filter.machine !== null && filter.machine !== fleetItself)) return [];
  return readPollSums(database, { period, work }).map((sums): DiagnosticsRow => ({
    id: sums.work,
    work: sums.work,
    step: null,
    title: titleOf(view, sums.work, null),
    jobTitle: null,
    machine: perMachine ? { id: fleetItself, name: fleetName } : null,
    runs: sums.runs,
    failed: sums.failedRuns,
    duration: describeBuckets(
      addBuckets(sums.succeededBuckets, sums.failedBuckets),
      Math.max(sums.slowestSucceeded, sums.slowestFailed),
    ),
    totalTime: sums.succeededRuns + sums.failedRuns > 0 ? sums.succeededTime + sums.failedTime : null,
    waiting: null,
    lastAt: sums.lastAt,
    lastText: formatMoment(new Date(sums.lastAt)),
    lastState: sums.lastState,
    isPoll: true,
  }));
}

const fleetName = 'Fleet itself';
export const unnamed = 'No name';

export const readMachineNames = (database: Reader) =>
  new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map(({ id, name }) => [id, name ?? unnamed]),
  );

/** For the filter. A machine without a name has had no work yet. */
export const listMachineChoices = (database: Reader) =>
  database
    .select({ id: machine.id, name: machine.name })
    .from(machine)
    .where(isNotNull(machine.name))
    .orderBy(machine.name)
    .all()
    .map(({ id, name }) => ({ id, name: name ?? unnamed }));

/** The single runs behind one row, a page at a time. */
export function listRuns(database: Database, request: RunsRequest): { runs: DiagnosticsRun[]; total: number } {
  const view = describeView(database, request);
  const isTask = view.from === scheduleRun;
  const isStep = view.from === jobStep;
  const order: SQL[] = [desc(view.startedAt), desc(view.from.id)];
  if (request.order === 'slowest') {
    const isMeasured = sql`${view.state} in ${[...measuredStates]}`;
    order.unshift(sql`case when ${isMeasured} then ${view.finishedAt} - ${view.startedAt} end desc nulls last`);
  }
  const fields = {
    id: view.from.id,
    jobId: isTask ? sql<string | null>`null` : isStep ? jobStep.jobId : job.id,
    machineId: view.machineId,
    state: view.state,
    startedAt: view.startedAt,
    finishedAt: view.finishedAt,
    waited: view.waited,
    note: isTask ? scheduleRun.skipReason : sql<string | null>`null`,
    timings: isTask ? scheduleRun.timings : sql<null>`null`,
  };
  const rows = isStep
    ? database.select(fields).from(jobStep).innerJoin(job, eq(jobStep.jobId, job.id))
    : database.select(fields).from(view.from);
  const totals = isStep
    ? database.select({ total: count() }).from(jobStep).innerJoin(job, eq(jobStep.jobId, job.id))
    : database.select({ total: count() }).from(view.from);
  const names = readMachineNames(database);
  const runs = rows
    .where(view.where)
    .orderBy(...order)
    .limit(runsOnPage)
    .offset((request.page - 1) * runsOnPage)
    .all()
    .map((row): DiagnosticsRun => {
      const startedAt = row.startedAt?.getTime() ?? 0;
      const { waits = {}, reads = [] }: RunTimings = row.timings ?? {};
      return {
        id: row.id,
        jobId: row.jobId,
        machineName: row.machineId && (names.get(row.machineId) ?? unnamed),
        startedText: formatMoment(new Date(startedAt)),
        state: row.state,
        note: row.note,
        duration:
          row.finishedAt && measuredStates.includes(row.state)
            ? Math.max(0, row.finishedAt.getTime() - startedAt)
            : null,
        waiting: row.waited,
        waits: waitReasons.flatMap((reason) => (waits[reason] ? [{ reason, milliseconds: waits[reason] }] : [])),
        reads: reads.map(({ machineId, ...read }) => ({
          ...read,
          machineName: names.get(machineId) ?? 'A machine that was deleted',
        })),
      };
    });
  return { runs, total: totals.where(view.where).get()?.total ?? 0 };
}
