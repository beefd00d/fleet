import { count, inArray, max } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { job, jobStep } from '../database/schema';

/** Enough to see that a job ended or got a step further. A step can change what pages show long before its job ends. */
export function readJobProgress(database: Reader) {
  const ofJobs = database
    .select({ last: max(job.finishedAt), ended: count(job.finishedAt) })
    .from(job)
    .get();
  const ofSteps = database
    .select({ last: max(jobStep.finishedAt), ended: count(jobStep.finishedAt) })
    .from(jobStep)
    .get();
  const unfinished = database
    .select({ id: job.id })
    .from(job)
    .where(inArray(job.status, ['queued', 'running']))
    .limit(1)
    .get();
  return {
    /** Another text after every end. The counts tell two ends in the same millisecond apart. */
    lastEnd: [ofJobs, ofSteps].map((ends) => `${ends?.last?.getTime() ?? 0} ${ends?.ended ?? 0}`).join(' '),
    hasUnfinished: unfinished !== undefined,
  };
}

export type JobProgress = ReturnType<typeof readJobProgress>;
