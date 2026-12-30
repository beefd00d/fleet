import type { Database } from '../server/database/connection';
import type { Job } from '../server/jobs/claimJob';

export interface JobHandler {
  /** Throws when the job failed. Stops soon after the signal, which means that the worker must end. */
  (context: { database: Database; job: Job; signal: AbortSignal }): Promise<void>;
}

/** Every kind of job, by the value of `job.type`. The worker leaves a job of an unknown kind in the queue. */
export const jobHandlers: Readonly<Record<string, JobHandler>> = {};
