import { and, eq, exists, or } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { job, jobStep } from '../database/schema';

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

export const isJobRunning = (database: Reader) =>
  Boolean(database.select({ id: job.id }).from(job).where(isHeldByWorker(database)).limit(1).get());
