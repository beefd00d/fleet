import { and, asc, eq, inArray, isNotNull, isNull, not, notInArray, or, sql } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { job, jobStep } from '../database/schema';
import { isUpdateRunning } from '../updates/updates';

export type Job = typeof job.$inferSelect;

/**
 * Takes the oldest queued job of a type the worker knows, or returns undefined. Never two jobs on one machine at once,
 * and none while Fleet is being updated.
 * The choice and the change are one statement, so that two workers cannot take the same job.
 */
export function claimJob(database: Database, knownTypes: readonly string[]): Job | undefined {
  const busyMachines = database.select({ machineId: job.machineId }).from(job).where(isRunningOnMachine());
  const next = database
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.status, 'queued'),
        inArray(job.type, [...knownTypes]),
        not(isUpdateRunning),
        or(isNull(job.machineId), notInArray(job.machineId, busyMachines)),
      ),
    )
    .orderBy(asc(job.createdAt), asc(job.id))
    .limit(1);
  return database
    .update(job)
    .set({ status: 'running', startedAt: new Date(), finishedAt: null })
    .where(eq(job.id, sql`(${next})`))
    .returning()
    .get();
}

/**
 * Marks jobs that were running when the last worker stopped. Only for the start of the worker: there is one worker,
 * so nothing can be running yet. Without this, such a job would block its machine for ever.
 */
export function failInterruptedJobs(database: Database): number {
  const finishedAt = new Date();
  return database.transaction((transaction) => {
    const interrupted = transaction
      .update(job)
      .set({ status: 'failed', finishedAt })
      .where(eq(job.status, 'running'))
      .returning({ id: job.id })
      .all()
      .map(({ id }) => id);
    transaction
      .update(jobStep)
      .set({ status: 'failed', finishedAt, error: 'The worker stopped while this step was running' })
      .where(and(eq(jobStep.status, 'running'), inArray(jobStep.jobId, interrupted)))
      .run();
    return interrupted.length;
  });
}

const isRunningOnMachine = () => and(eq(job.status, 'running'), isNotNull(job.machineId));
