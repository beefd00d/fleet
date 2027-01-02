import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Database, Reader } from '../database/connection';
import { integrationState, job, jobStep, machine, scheduleRun, taskRequest } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { queueJob, type JobStarted } from '../jobs/changeJobs';
import { noLogServers, readLogServers } from '../logServers/logServers';
import { listCheckedMachines } from '../machines/checkedMachines';
import { taskDefinitions } from '../../shared';
import { harmlessLines } from './errorQuery';
import { isBehind, isCountOld, isShort } from './errorCounts';
import { isHidden, listIgnoreRules } from './ignoreRules';
import { readLogCounts, readLogErrors } from './logSnapshots';

const formatIso = (moment: string) => formatMoment(new Date(moment));
const jobType = 'read_log_errors';
const isOfMachine = (machineId: string) =>
  and(eq(job.type, jobType), sql`json_extract(${job.parameters}, '$.logErrorsOf') = ${machineId}`);

const readLastJob = (database: Reader, machineId: string) =>
  database
    .select({ id: job.id, status: job.status, error: jobStep.error })
    .from(job)
    .innerJoin(jobStep, eq(jobStep.jobId, job.id))
    .where(isOfMachine(machineId))
    .orderBy(desc(job.createdAt), desc(job.id))
    .limit(1)
    .get();
const isActive = (row: ReturnType<typeof readLastJob>) => row?.status === 'queued' || row?.status === 'running';

const isCounting = (database: Reader) =>
  Boolean(
    database.select({ id: taskRequest.id }).from(taskRequest).where(eq(taskRequest.taskKey, 'log_counts')).get() ??
    database
      .select({ id: scheduleRun.id })
      .from(scheduleRun)
      .where(and(eq(scheduleRun.taskKey, 'log_counts'), isNull(scheduleRun.finishedAt)))
      .get(),
  );

/** Why the last counting failed for all machines at once, and when it began, or null. */
function readPollProblem(database: Reader) {
  const integration = taskDefinitions.log_counts.integration ?? '';
  const row = database.select().from(integrationState).where(eq(integrationState.integration, integration)).get();
  // That counting was before the first log server.
  if (!row?.problem || (row.problem === noLogServers && readLogServers(database)?.length !== 0)) return null;
  return { text: row.problem, at: row.lastAttemptAt };
}

/** Everything that the tab Errors shows. Null for a machine whose logs Fleet does not read. */
export function describeErrors(database: Reader, machineId: string, now = new Date()) {
  if (!listCheckedMachines(database).some(({ id }) => id === machineId)) return null;
  const nameOf = (id: string) =>
    database.select({ name: machine.name }).from(machine).where(eq(machine.id, id)).get()?.name ?? 'a log server';
  const saved = readLogCounts(database, machineId);
  const counts = saved?.counts;
  const rules = listIgnoreRules(database, machineId);
  const errors = readLogErrors(database, machineId, now);
  // The first lines can arrive after the last count, and then the list of errors knows better why there is no count.
  const isOver = (at: Date | null | undefined) =>
    !counts && errors !== null && Boolean(at) && errors.savedAt > (at ?? now);
  const pollProblem = readPollProblem(database);
  const lastJob = readLastJob(database, machineId);
  return {
    isCollected: readLogServers(database)?.length !== 0,
    counts: counts
      ? {
          errors: counts.errors,
          hidden: counts.hidden,
          harmless: counts.harmless,
          unclassified: counts.unclassified,
          serverName: nameOf(counts.serverId),
          lastLineAt: formatIso(counts.lastLineAt),
          isBehind: isBehind(counts.countedAt, counts.lastLineAt),
          /** When the server has no lines of the whole time. */
          linesSince: isShort(counts.countedAt, counts.firstLineAt) ? formatIso(counts.firstLineAt) : null,
          countedAt: formatIso(counts.countedAt),
          isOld: isCountOld(database, now)(counts.countedAt),
        }
      : null,
    /** Why the counts are missing or old. */
    problem:
      (pollProblem && !isOver(pollProblem.at) ? pollProblem.text : null) ??
      (isOver(saved?.savedAt) ? null : (saved?.problem ?? null)),
    isCounting: isCounting(database),
    isReading: isActive(lastJob),
    readProblem: lastJob?.status === 'failed' ? (lastJob.error ?? 'It failed') : null,
    reading: errors && {
      groups: errors.groups
        .filter((group) => !isHidden(group, rules))
        .map((group) => ({ ...group, firstAt: formatIso(group.firstAt), lastAt: formatIso(group.lastAt) })),
      isMore: errors.isMore,
      serverName: nameOf(errors.serverId),
      readAt: formatMoment(errors.savedAt),
      /** Set when nothing newer had arrived on that server. It can be another one than that of the counts. */
      noLinesAfter: isBehind(errors.askedAt, errors.lastLineAt) ? formatIso(errors.lastLineAt) : null,
      linesSince: isShort(errors.askedAt, errors.firstLineAt) ? formatIso(errors.firstLineAt) : null,
    },
    /** What is left out of the errors on every machine, when this one has such lines. */
    harmlessLines: counts?.harmless ? harmlessLines : [],
    rules: rules.map((rule) => ({
      id: rule.id,
      pattern: rule.pattern,
      service: rule.service,
      isForAll: rule.machineId === null,
      hiddenSince: formatMoment(rule.createdAt),
    })),
  };
}
export type MachineErrors = NonNullable<ReturnType<typeof describeErrors>>;

/** Once at a time for each machine. It belongs to no machine, so it waits for no other job there and holds up none. */
export const startErrorReading = (database: Database, machineId: string): JobStarted =>
  database.transaction(
    (transaction): JobStarted => {
      if (!listCheckedMachines(transaction).some(({ id }) => id === machineId)) {
        return { ok: false, problem: "Fleet does not read this machine's logs" };
      }
      if (readLogServers(transaction)?.length === 0) return { ok: false, problem: noLogServers };
      const last = readLastJob(transaction, machineId);
      if (last && isActive(last)) return { ok: true, jobId: last.id };
      return { ok: true, jobId: queueJob(transaction, jobType, null, { logErrorsOf: machineId }) };
    },
    { behavior: 'immediate' },
  );
