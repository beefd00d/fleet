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
import { describeSpread } from './spread';

const dayMilliseconds = 86_400_000;

type State = DiagnosticsRow['lastState'];
type Scope = Pick<DiagnosticsRequest, 'view' | 'period' | 'machine'> & { work: string | null; step?: string | null };

/** The same columns for each view, so that one function counts them and one lists them. Moments are in milliseconds. */
function describeView(database: Reader, { view, period, machine: machineFilter, work, step }: Scope) {
  const since = new Date(Date.now() - diagnosticPeriods[period] * dayMilliseconds);
  const isMachine = (column: typeof job.machineId | typeof scheduleRun.machineId) => {
    if (machineFilter === null) return undefined;
    return machineFilter === fleetItself ? isNull(column) : eq(column, machineFilter);
  };
  if (view === 'tasks') {
    // The plus keeps SQLite, which knows nothing about how many rows there are, from the index that begins with the task. For all
    // machines the one with the start is many times faster.
    const taskKey = machineFilter === null ? sql`+${scheduleRun.taskKey}` : sql`${scheduleRun.taskKey}`;
    const isCutOff = sql`json_extract(${scheduleRun.timings}, '$.isCutOff') is not null`;
    return {
      work: scheduleRun.taskKey,
      step: sql<string | null>`null`,
      machineId: scheduleRun.machineId,
      state: sql<State>`case when ${scheduleRun.result} = 'failed' and ${isCutOff} then 'interrupted' else ${scheduleRun.result} end`,
      startedAt: scheduleRun.startedAt,
      finishedAt: scheduleRun.finishedAt,
      queuedAt: sql<number | null>`${scheduleRun.dueAt}`,
      from: scheduleRun,
      where: and(
        gte(scheduleRun.startedAt, since),
        isMachine(scheduleRun.machineId),
        // What an older or newer version left has no title.
        work === null ? sql`${taskKey} in ${Object.keys(taskDefinitions)}` : sql`${taskKey} = ${work}`,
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
    work === null ? inArray(job.type, Object.keys(jobTitles)) : eq(job.type, work),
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
      queuedAt: sql<number | null>`coalesce(${job.queuedAt}, ${job.createdAt})`,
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
    queuedAt: sql<number | null>`null`,
    from: jobStep,
    where: and(gte(jobStep.startedAt, since), step ? eq(jobStep.key, step) : undefined, jobsWhere),
  };
}

const titleOf = (view: Scope['view'], work: string, step: string | null) => {
  if (view === 'tasks') return taskDefinitions[work as TaskKey].title;
  if (step === null) return jobTitles[work as JobType];
  return step in jobStepTitles ? jobStepTitles[step as JobStepKey] : step;
};

/** The database gives numbers for what is no plain column. */
type Counted = [
  work: string,
  step: string | null,
  machineId: string | null,
  state: State,
  startedAt: number,
  finishedAt: number | null,
  queuedAt: number | null,
];

interface Group {
  work: string;
  step: string | null;
  machineId: string | null;
  runs: number;
  failed: number;
  durations: number[];
  waits: number[];
  lastAt: number;
  lastState: State;
}

/** Only of what came to its own end. A skipped run did not do its work, and one that was cut off ended with Fleet. */
const measuredStates: readonly State[] = ['succeeded', 'failed'];

/** One row for each task, type of job or step, and for each machine when that is asked for. Slowest of all: 30 days of 100 machines. */
export function readDiagnostics(database: Database, request: DiagnosticsRequest): DiagnosticsRow[] {
  const view = describeView(database, request);
  const fields = {
    work: view.work,
    step: view.step,
    machineId: view.machineId,
    state: view.state,
    startedAt: view.startedAt,
    finishedAt: view.finishedAt,
    queuedAt: view.queuedAt,
  };
  const query =
    view.from === jobStep
      ? database.select(fields).from(jobStep).innerJoin(job, eq(jobStep.jobId, job.id)).where(view.where)
      : database.select(fields).from(view.from).where(view.where);
  const { sql: text, params } = query.toSQL();
  const groups = new Map<string, Group>();
  // One after the other, because all of them at once would take much memory.
  const rows = database.$client
    .prepare<unknown[], Counted>(text)
    .raw()
    .iterate(...params);
  for (const [work, step, machineId, state, startedAt, finishedAt, queuedAt] of rows) {
    const id = JSON.stringify([work, step, request.perMachine ? machineId : null]);
    let group = groups.get(id);
    if (!group) {
      group = { work, step, machineId, runs: 0, failed: 0, durations: [], waits: [], lastAt: 0, lastState: state };
      groups.set(id, group);
    }
    group.runs += 1;
    if (state === 'failed') group.failed += 1;
    if (finishedAt !== null && measuredStates.includes(state))
      group.durations.push(Math.max(0, finishedAt - startedAt));
    if (queuedAt !== null) group.waits.push(Math.max(0, startedAt - queuedAt));
    if (startedAt >= group.lastAt) {
      group.lastAt = startedAt;
      group.lastState = state;
    }
  }
  const names = readMachineNames(database);
  return [...groups].map(([id, { work, step, machineId, runs, failed, durations, waits, lastAt, lastState }]) => ({
    id,
    work,
    step,
    title: titleOf(request.view, work, step),
    jobTitle: step === null ? null : jobTitles[work as JobType],
    machine: request.perMachine
      ? { id: machineId ?? fleetItself, name: machineId ? (names.get(machineId) ?? unnamed) : fleetName }
      : null,
    runs,
    failed,
    duration: describeSpread(durations),
    waiting: describeSpread(waits),
    lastAt,
    lastText: formatMoment(new Date(lastAt)),
    lastState,
  }));
}

const fleetName = 'Fleet itself';
const unnamed = 'No name';

const readMachineNames = (database: Reader) =>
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
    queuedAt: view.queuedAt,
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
        waiting: row.queuedAt === null ? null : Math.max(0, startedAt - row.queuedAt),
        waits: waitReasons.flatMap((reason) => (waits[reason] ? [{ reason, milliseconds: waits[reason] }] : [])),
        reads: reads.map(({ machineId, ...read }) => ({
          ...read,
          machineName: names.get(machineId) ?? 'A machine that was deleted',
        })),
      };
    });
  return { runs, total: totals.where(view.where).get()?.total ?? 0 };
}
