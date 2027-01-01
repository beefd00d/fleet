import { and, eq, exists, inArray, ne, or, sql } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsChange, job, jobStep } from '../database/schema';

/** Also a job that was cancelled while one of its steps still runs, until the worker has stopped that step. */
export const isHeldByWorker = (database: Reader) =>
  or(
    eq(job.status, 'running'),
    exists(
      database
        .select({ id: jobStep.id })
        .from(jobStep)
        .where(and(eq(jobStep.jobId, job.id), eq(jobStep.status, 'running'))),
    ),
  );

/** A restart in the window of a machine that has not begun. It can wait for hours, and asks everything again after any other job. */
const isWaitingForWindow = sql`(${job.type} = 'restart_machine' and ${job.status} = 'queued'
  and json_extract(${job.parameters}, '$.restartUntil') is not null and json_extract(${job.parameters}, '$.restart') is null)`;

/** A benchmark that has a time to begin or waits for another one. It asks everything again when it begins, so nothing waits for it. */
const isWaitingBenchmark = sql`(${job.type} = 'run_benchmark' and ${job.status} = 'queued'
  and json_extract(${job.parameters}, '$.notBefore') is not null)`;

/** Whether a job of this machine waits or runs. */
export const hasJobAhead = (database: Reader, machineId: string) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.machineId, machineId),
          or(eq(job.status, 'queued'), isHeldByWorker(database)),
          sql`not ${isWaitingForWindow}`,
          sql`not ${isWaitingBenchmark}`,
        ),
      )
      .limit(1)
      .get(),
  );

export const isJobRunning = (database: Reader) =>
  Boolean(database.select({ id: job.id }).from(job).where(isHeldByWorker(database)).limit(1).get());

/** Whether a job still has to change records for this save. One that only waits for public DNS or tests the site has not. */
export const isSaveUnfinished = (database: Reader, saveId: string) => hasUnfinishedChange(database, 'saveId', saveId);

/** Whether a job still has to put back what this save changed. */
export const isBeingUndone = (database: Reader, saveId: string) => hasUnfinishedChange(database, 'undoes', saveId);

/** For a job joined with its step `change_records`: it still has to change records, or does so now. */
export const hasChangeAhead = or(
  eq(jobStep.status, 'running'),
  and(eq(jobStep.status, 'pending'), inArray(job.status, ['queued', 'running'])),
);

const hasUnfinishedChange = (database: Reader, field: 'saveId' | 'undoes', saveId: string) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .innerJoin(jobStep, and(eq(jobStep.jobId, job.id), eq(jobStep.key, 'change_records')))
      .where(and(sql`json_extract(${job.parameters}, ${`$.save.${field}`}) = ${saveId}`, hasChangeAhead))
      .limit(1)
      .get(),
  );

/** Whether the owner undid this save. An undo that ended before its first change does not count. */
export const isSaveUndone = (database: Reader, saveId: string) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          sql`json_extract(${job.parameters}, '$.save.undoes') = ${saveId}`,
          or(
            inArray(job.status, ['queued', 'succeeded']),
            isHeldByWorker(database),
            exists(
              database
                .select({ id: dnsChange.id })
                .from(dnsChange)
                .where(
                  and(
                    sql`${dnsChange.saveId} = json_extract(${job.parameters}, '$.save.saveId')`,
                    ne(dnsChange.result, 'failed'),
                  ),
                ),
            ),
          ),
        ),
      )
      .limit(1)
      .get(),
  );
