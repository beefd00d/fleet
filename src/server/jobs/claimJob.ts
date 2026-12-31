import { and, asc, eq, inArray, isNotNull, isNull, not, notInArray, or, sql } from 'drizzle-orm';
import type { Database, Reader, Transaction } from '../database/connection';
import { job, jobStep } from '../database/schema';
import { isUpdateRunning } from '../updates/updates';
import { isHeldByWorker } from './runningJobs';

export type Job = typeof job.$inferSelect;

/** The note of a step that ended because the worker did. A page shows such a step and its job as interrupted. */
export const interruptedNote = "Fleet's worker stopped before this step had finished. Run it again to continue";

export const cancelledNote = 'Cancelled while this step was running';

/**
 * Takes the oldest queued job of a type the worker knows, except one that looks again later, or returns undefined. Never two jobs on one machine at once,
 * and none while Fleet is being updated.
 * The choice and the change are one statement, so that two workers cannot take the same job.
 */
export function claimJob(database: Database, knownTypes: readonly string[]): Job | undefined {
  const now = new Date();
  const busyMachines = database
    .select({ machineId: job.machineId })
    .from(job)
    .where(and(isHeldByWorker(database), isNotNull(job.machineId)));
  const next = database
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.status, 'queued'),
        inArray(job.type, [...knownTypes]),
        not(isUpdateRunning),
        sql`coalesce(json_extract(${job.parameters}, '$.notBefore'), 0) <= ${now.getTime()}`,
        or(isNull(job.machineId), notInArray(job.machineId, busyMachines)),
      ),
    )
    .orderBy(asc(job.createdAt), asc(job.id))
    .limit(1);
  return database
    .update(job)
    .set({
      status: 'running',
      // One that looks again has been under way since its first time.
      startedAt: sql`iif(json_extract(${job.parameters}, '$.notBefore') is null, ${sql.param(now, job.startedAt)}, ${job.startedAt})`,
      finishedAt: null,
    })
    .where(eq(job.id, sql`(${next})`))
    .returning()
    .get();
}

/**
 * Ends what was running when the last worker stopped, and calls `onEnd` for each job. Only for the start of the
 * worker: there is one worker, so nothing can be running yet. Without this, such a job would block its machine for ever.
 */
export function endInterruptedJobs(database: Database, onEnd: (transaction: Transaction, ended: Job) => void): number {
  return database.transaction(
    (transaction) => {
      const interrupted = transaction.select().from(job).where(isHeldByWorker(transaction)).all();
      transaction
        .update(jobStep)
        .set({ status: 'failed', finishedAt: new Date(), error: interruptedNote })
        .where(eq(jobStep.status, 'running'))
        .run();
      for (const row of interrupted) {
        // A job that was cancelled stays cancelled.
        onEnd(transaction, row.status === 'running' ? endInterruptedJob(transaction, row.id) : row);
      }
      return interrupted.length;
    },
    { behavior: 'immediate' },
  );
}

/** Also marks the next step when the worker stopped between two steps, so that the page can say why the job ended. */
export function endInterruptedJob(database: Transaction, jobId: string): Job {
  const steps = database.select().from(jobStep).where(eq(jobStep.jobId, jobId)).orderBy(asc(jobStep.order)).all();
  const next = steps.find(({ status }) => status === 'pending');
  if (next && !steps.some(({ status }) => status === 'failed')) {
    database.update(jobStep).set({ status: 'failed', error: interruptedNote }).where(eq(jobStep.id, next.id)).run();
  }
  const isFinished = steps.length > 0 && steps.every(({ status }) => status === 'succeeded' || status === 'skipped');
  return database
    .update(job)
    .set({ status: isFinished ? 'succeeded' : 'failed', finishedAt: new Date() })
    .where(eq(job.id, jobId))
    .returning()
    .get();
}

export const listQueuedJobs = (database: Reader): string[] =>
  database
    .select({ id: job.id })
    .from(job)
    .where(eq(job.status, 'queued'))
    .all()
    .map(({ id }) => id);
