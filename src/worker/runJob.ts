import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../server/database/connection';
import { job as jobTable, jobStep } from '../server/database/schema';
import { isDiskFull } from '../server/disk';
import { endInterruptedJob, interruptedNote, type Job } from '../server/jobs/claimJob';
import { saveJobParameters } from '../server/jobs/jobParameters';
import { describeError, writeLog } from '../server/log';
import { hideSecrets } from '../server/secrets/hideSecrets';
import { eraseQueuedLogin } from '../server/secrets/queuedLogins';
import type { WorkerSettings } from '../server/settings';
import { jobDiskFullProblem, type FailureReason } from '../shared';
import { StepFailure, type JobContext, type Step, type StepOutput } from './jobContext';
import type { JobDefinition } from './jobDefinitions';
import { saveUntilItWorks } from './saveUntilItWorks';
import { StepLog } from './stepLog';

const cancelCheckMilliseconds = 500;
const unsavedProblem = 'The state of a job could not be saved';
export const cancelledNote = 'Cancelled while this step was running';

type StepRow = typeof jobStep.$inferSelect;

interface Options {
  database: Database;
  settings: WorkerSettings;
  definitions: Readonly<Partial<Record<string, JobDefinition>>>;
  /** Aborted when the worker stops. */
  stopping: AbortSignal;
}

/** Runs the steps of a claimed job that have not succeeded, and saves how it ended. Never throws. */
export async function runJob(job: Job, { database, settings, definitions, stopping }: Options) {
  const cancelled = new AbortController();
  const cancelTimer = setInterval(() => {
    try {
      if (isCancelled(database, job.id)) cancelled.abort();
    } catch (error) {
      writeLog('warning', 'Could not see whether a job was cancelled', { error: describeError(error) });
    }
  }, cancelCheckMilliseconds);
  let directory: string | undefined;
  const secrets = new Set<string>();
  const definition = definitions[job.type];
  try {
    directory = mkdtempSync(join(tmpdir(), 'fleet-job-'));
    const context: Omit<JobContext, StepOutput> = {
      database,
      settings,
      job,
      signal: AbortSignal.any([stopping, cancelled.signal]),
      directory,
      protectSecret: (secret) => secrets.add(secret),
    };
    if (!definition) throw new Error(`There is no definition for jobs of type ${job.type}`);
    definition.begin?.(context);
    const steps = database.select().from(jobStep).where(eq(jobStep.jobId, job.id)).orderBy(asc(jobStep.order)).all();
    let hasFailed = false;
    for (const row of steps.filter(({ status }) => status === 'pending')) {
      if (stopping.aborted || isCancelled(database, job.id)) break;
      const step = definition.steps[row.key];
      if (!(await runStep(row, step, context, { secrets, stopping, cancelled: cancelled.signal }))) {
        hasFailed = true;
        break;
      }
    }
    await saveUntilItWorks(() => endJob(database, job.id, { hasFailed, isStopping: stopping.aborted, definition }), {
      signal: stopping,
      problem: unsavedProblem,
    });
  } catch (error) {
    writeLog('error', 'A job failed', {
      jobId: job.id,
      type: job.type,
      error: hideSecrets(describeError(error), secrets),
    });
    const reason = explainUnexpected(error, secrets);
    await saveUntilItWorks(() => endJob(database, job.id, { hasFailed: true, isStopping: false, definition, reason }), {
      signal: stopping,
      problem: unsavedProblem,
    });
  } finally {
    clearInterval(cancelTimer);
    try {
      eraseQueuedLogin(settings, job.id);
      if (directory) rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      writeLog('error', 'The files of a job could not be deleted', { jobId: job.id, error: describeError(error) });
    }
  }
}

/** False when the job must not go on. */
async function runStep(
  row: StepRow,
  step: Step | undefined,
  context: Omit<JobContext, StepOutput>,
  { secrets, stopping, cancelled }: { secrets: ReadonlySet<string>; stopping: AbortSignal; cancelled: AbortSignal },
): Promise<boolean> {
  const { database, job } = context;
  database
    .update(jobStep)
    .set({ status: 'running', startedAt: new Date(), finishedAt: null, error: null })
    .where(eq(jobStep.id, row.id))
    .run();
  const log = new StepLog(database, row.id, secrets);
  let result: Pick<StepRow, 'status' | 'error'>;
  let failureReason: FailureReason | undefined;
  try {
    // A line between the output of the last try and this one.
    if (row.output) log.write(`--- Run again on ${new Date().toISOString()}`);
    if (!step) throw new Error(`There is no step ${row.key}`);
    const outcome = await step({ ...context, log: log.write, saveOutput: () => log.save() });
    result =
      outcome.status === 'skipped' ? { status: 'skipped', error: outcome.note } : { status: 'succeeded', error: null };
    if (outcome.status === 'skipped') log.write(`Skipped: ${outcome.note}`);
  } catch (error) {
    const reason = hideSecrets(describeError(error), secrets);
    if (stopping.aborted) result = { status: 'failed', error: interruptedNote };
    else if (cancelled.aborted) result = { status: 'failed', error: cancelledNote };
    else {
      result = {
        status: 'failed',
        error: error instanceof StepFailure ? reason : explainUnexpected(error, secrets),
      };
      if (error instanceof StepFailure) failureReason = error.reason;
      writeLog('error', 'A step of a job failed', { jobId: job.id, step: row.key, error: reason });
    }
    log.write(result.error ?? '');
  } finally {
    log.close();
  }
  await saveUntilItWorks(
    () => {
      log.save();
      database.transaction(
        (transaction) => {
          transaction
            .update(jobStep)
            .set({ ...result, finishedAt: new Date() })
            .where(eq(jobStep.id, row.id))
            .run();
          if (failureReason) saveJobParameters(transaction, job.id, { failureReason });
        },
        { behavior: 'immediate' },
      );
    },
    { signal: stopping, problem: unsavedProblem },
  );
  return result.status !== 'failed';
}

const explainUnexpected = (error: unknown, secrets: ReadonlySet<string>) =>
  isDiskFull(error) ? jobDiskFullProblem : `Something unexpected failed: ${hideSecrets(describeError(error), secrets)}`;

const isCancelled = (database: Database, jobId: string) =>
  database.select({ status: jobTable.status }).from(jobTable).where(eq(jobTable.id, jobId)).get()?.status !== 'running';

interface JobEnd {
  hasFailed: boolean;
  isStopping: boolean;
  definition: JobDefinition | undefined;
  /** Why it failed outside its steps. Shown at the step that would have been next. */
  reason?: string;
}

function endJob(database: Database, jobId: string, { hasFailed, isStopping, definition, reason }: JobEnd) {
  database.transaction(
    (transaction) => {
      if (reason) {
        const next = transaction
          .select({ id: jobStep.id })
          .from(jobStep)
          .where(and(eq(jobStep.jobId, jobId), inArray(jobStep.status, ['pending', 'running'])))
          .orderBy(asc(jobStep.order))
          .get();
        if (next) {
          transaction
            .update(jobStep)
            .set({ status: 'failed', error: reason, finishedAt: new Date() })
            .where(eq(jobStep.id, next.id))
            .run();
        }
      }
      const row = transaction.select().from(jobTable).where(eq(jobTable.id, jobId)).get();
      if (row?.status === 'running' && isStopping) {
        endInterruptedJob(transaction, jobId);
      } else if (row?.status === 'running') {
        transaction
          .update(jobTable)
          .set({ status: hasFailed ? 'failed' : 'succeeded', finishedAt: new Date() })
          .where(eq(jobTable.id, jobId))
          .run();
      }
      const ended = transaction.select().from(jobTable).where(eq(jobTable.id, jobId)).get();
      if (ended) definition?.end?.(transaction, ended);
    },
    { behavior: 'immediate' },
  );
}
