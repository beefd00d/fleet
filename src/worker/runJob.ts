import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, Transaction } from '../server/database/connection';
import { job as jobTable, jobStep } from '../server/database/schema';
import { isDiskFull } from '../server/disk';
import { cancelledNote, interruptedNote, settleInterruptedJob, stoppedNote, type Job } from '../server/jobs/claimJob';
import { saveJobParameters, saveOptionalStepProblem } from '../server/jobs/jobParameters';
import { describeError, writeLog } from '../server/log';
import { hideSecrets } from '../server/secrets/hideSecrets';
import { eraseQueuedLogin } from '../server/secrets/queuedLogins';
import type { WorkerSettings } from '../server/settings';
import { jobDiskFullProblem, type FailureReason } from '../shared';
import { checkAfterJob } from './checkAfterJob';
import { StepFailure, type JobContext, type Step } from './jobContext';
import type { JobDefinition } from './jobDefinitions';
import { saveUntilItWorks } from './saveUntilItWorks';
import { StepLog } from './stepLog';

const cancelCheckMilliseconds = 500;
const unsavedProblem = 'The state of a job could not be saved';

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
    const context: Omit<JobContext, 'log' | 'startedAt' | 'isLookingAgain'> = {
      database,
      settings,
      job,
      signal: AbortSignal.any([stopping, cancelled.signal]),
      directory,
      protectSecret: (secret) => secrets.add(secret),
      secrets,
    };
    if (!definition) throw new Error(`There is no definition for jobs of type ${job.type}`);
    definition.begin?.(context);
    const steps = database.select().from(jobStep).where(eq(jobStep.jobId, job.id)).orderBy(asc(jobStep.order)).all();
    let hasFailed = false;
    let isWaiting = false;
    for (const row of steps.filter(({ status }) => status === 'pending')) {
      if (stopping.aborted || isCancelled(database, job.id)) break;
      const step = definition.steps[row.key];
      const status = await runStep(row, step, context, {
        secrets,
        stopping,
        cancelled: cancelled.signal,
        isOptional: definition.optionalSteps?.includes(row.key) ?? false,
        isLast: row === steps.at(-1),
      });
      hasFailed = status === 'failed';
      isWaiting = status === 'pending';
      if (hasFailed || isWaiting) break;
    }
    // It is in the queue again, or was cancelled.
    if (isWaiting) return;
    await saveUntilItWorks(() => endJob(database, job.id, { hasFailed, isStopping: stopping.aborted, definition }), {
      signal: stopping,
      problem: unsavedProblem,
    });
  } catch (error) {
    forgetLogin(settings, job);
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
    forgetLogin(settings, job);
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      writeLog('error', 'The files of a job could not be deleted', { jobId: job.id, error: describeError(error) });
    }
  }
}

/**
 * Before the end of a job is saved too, because that can take until somebody frees the disk. The worker tries again when
 * this fails, see `eraseLeftLogins`.
 */
function forgetLogin(settings: WorkerSettings, job: Job) {
  try {
    eraseQueuedLogin(settings, job);
  } catch (error) {
    writeLog('error', 'The login of a job could not be erased', { jobId: job.id, error: describeError(error) });
  }
}

/** How the step is saved. The job goes on after `succeeded` and `skipped` only. `pending` means that it looks again later. */
async function runStep(
  row: StepRow,
  step: Step | undefined,
  context: Omit<JobContext, 'log' | 'startedAt' | 'isLookingAgain'>,
  {
    secrets,
    stopping,
    cancelled,
    isOptional,
    isLast,
  }: {
    secrets: ReadonlySet<string>;
    stopping: AbortSignal;
    cancelled: AbortSignal;
    isOptional: boolean;
    isLast: boolean;
  },
): Promise<StepRow['status']> {
  const { database, settings, job } = context;
  // Only a step that waited has a time and has not ended. Running a job again takes it away.
  const isLookingAgain = row.startedAt !== null;
  const startedAt = row.startedAt ?? new Date();
  database
    .update(jobStep)
    .set({ status: 'running', startedAt, finishedAt: null, error: isLookingAgain ? row.error : null })
    .where(eq(jobStep.id, row.id))
    .run();
  const log = new StepLog(database, row.id, secrets);
  let result: Pick<StepRow, 'status' | 'error'>;
  let failureReason: FailureReason | undefined;
  let optionalStepProblem: string | null = null;
  let until: Date | undefined;
  try {
    // A line between the output of the last try and this one.
    if (row.output && !isLookingAgain) log.write(`--- Run again on ${new Date().toISOString()}`);
    if (!step) throw new Error(`There is no step ${row.key}`);
    const outcome = await step({ ...context, startedAt, isLookingAgain, log: log.write });
    if (outcome.status === 'waiting') ({ until } = outcome);
    result = { status: outcome.status === 'waiting' ? 'pending' : outcome.status, error: outcome.note ?? null };
    if (outcome.status === 'skipped') log.write(`Skipped: ${outcome.note}`);
  } catch (error) {
    const reason = hideSecrets(describeError(error), secrets);
    if (stopping.aborted) result = { status: 'failed', error: interruptedNote };
    else if (cancelled.aborted) result = { status: 'failed', error: cancelledNote };
    else {
      const problem = error instanceof StepFailure ? reason : explainUnexpected(error, secrets);
      if (isOptional) {
        optionalStepProblem = problem;
        result = { status: 'skipped', error: `Not done, and the job continued without it. ${problem}` };
      } else {
        result = { status: 'failed', error: problem };
        if (error instanceof StepFailure) failureReason = error.reason;
      }
      writeLog('error', 'A step of a job failed', { jobId: job.id, step: row.key, error: reason });
    }
    // Whether it goes on by itself is only known when the job is settled.
    log.write(stopping.aborted ? stoppedNote : (result.error ?? ''));
  } finally {
    log.close();
  }
  if (result.status === 'failed' || (isLast && result.status !== 'pending')) forgetLogin(settings, job);
  await saveUntilItWorks(
    () => {
      log.save();
      database.transaction(
        (transaction) => {
          transaction
            .update(jobStep)
            .set({ ...result, finishedAt: until ? null : new Date() })
            .where(eq(jobStep.id, row.id))
            .run();
          if (failureReason) saveJobParameters(transaction, job.id, { failureReason });
          if (isOptional)
            saveOptionalStepProblem(transaction, job.id, { stepKey: row.key, problem: optionalStepProblem });
          if (until && !putBackInQueue(transaction, job.id, until)) {
            transaction
              .update(jobStep)
              .set({ status: 'failed', error: cancelledNote, finishedAt: new Date() })
              .where(eq(jobStep.id, row.id))
              .run();
          }
        },
        { behavior: 'immediate' },
      );
    },
    { signal: stopping, problem: unsavedProblem },
  );
  return result.status;
}

/** Until then the job takes no place from others. False for one that was cancelled meanwhile, which stays cancelled. */
function putBackInQueue(transaction: Transaction, jobId: string, until: Date): boolean {
  saveJobParameters(transaction, jobId, { notBefore: until.getTime() });
  const { changes } = transaction
    .update(jobTable)
    .set({ status: 'queued' })
    .where(and(eq(jobTable.id, jobId), eq(jobTable.status, 'running')))
    .run();
  return changes > 0;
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
        settleInterruptedJob(transaction, row);
      } else if (row?.status === 'running') {
        transaction
          .update(jobTable)
          .set({ status: hasFailed ? 'failed' : 'succeeded', finishedAt: new Date() })
          .where(eq(jobTable.id, jobId))
          .run();
      }
      const ended = transaction.select().from(jobTable).where(eq(jobTable.id, jobId)).get();
      if (!ended) return;
      definition?.end?.(transaction, ended);
      checkAfterJob(transaction, ended);
    },
    { behavior: 'immediate' },
  );
}
