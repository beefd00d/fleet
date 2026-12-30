import { and, eq } from 'drizzle-orm';
import type { Database } from '../server/database/connection';
import { job as jobTable } from '../server/database/schema';
import type { Job } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import type { JobHandler } from './jobHandlers';

/** Runs a claimed job and saves how it ended. A failure never stops the worker. */
export async function runJob(
  database: Database,
  job: Job,
  handlers: Readonly<Record<string, JobHandler>>,
  signal: AbortSignal,
) {
  let status: 'succeeded' | 'failed' = 'succeeded';
  try {
    const handler = handlers[job.type];
    if (!handler) {
      throw new Error(`There is no handler for jobs of type ${job.type}`);
    }
    await handler({ database, job, signal });
  } catch (error) {
    status = 'failed';
    writeLog('error', 'A job failed', { jobId: job.id, type: job.type, error: describeError(error) });
  }
  database
    .update(jobTable)
    .set({ status, finishedAt: new Date() })
    // Not when the job was cancelled in the meantime.
    .where(and(eq(jobTable.id, job.id), eq(jobTable.status, 'running')))
    .run();
}
