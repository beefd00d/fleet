import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Database, Reader, Transaction } from '../database/connection';
import { job, jobStep, machine } from '../database/schema';
import { isUpdateRunning } from '../updates/updates';
import { jobParametersSchema } from './jobParameters';
import { isHeldByWorker } from './runningJobs';

export type Job = typeof job.$inferSelect;

/** The note of a step that ended because the worker did. A page shows such a step and its job as interrupted. */
export const interruptedNote = "Fleet's worker stopped before this step had finished. Run it again to continue";
/** For the output of the step, which stays when the job goes on by itself. */
export const stoppedNote = "Fleet's worker stopped before this step had finished";
const continuedNote = 'Fleet goes on with this step by itself after its worker stopped';

export const cancelledNote = 'Cancelled while this step was running';

/**
 * Takes the queued job of a type the worker knows that is ready the longest, or returns undefined. Never two jobs on one
 * machine at once, none on a home gateway beside one on another machine there, and none while Fleet is being updated. Of the jobs of a name that look again and again only one asks DNS servers at a
 * time, and one a site, so that any number of them leaves room for others, and a site that is slow holds up no look at DNS.
 * The choice and the change are one statement, so that two workers cannot take the same job.
 */
export function claimJob(database: Database, knownTypes: readonly string[]): Job | undefined {
  const now = new Date();
  const busyMachines = database
    .select({ machineId: job.machineId })
    .from(job)
    .where(and(isHeldByWorker(database), isNotNull(job.machineId)));
  const working = alias(machine, 'working_machine');
  const neighbor = alias(machine, 'neighbor');
  // Fleet reaches the others at a home through the gateway, and a job on the gateway can restart it or cut its connections.
  const besideGateway = database
    .select({ id: neighbor.id })
    .from(job)
    .innerJoin(working, eq(working.id, job.machineId))
    .innerJoin(neighbor, and(eq(neighbor.locationId, working.locationId), ne(neighbor.id, working.id)))
    .where(
      and(
        isHeldByWorker(database),
        eq(working.hosting, 'home'),
        eq(neighbor.hosting, 'home'),
        or(eq(working.isHomeGateway, true), eq(neighbor.isHomeGateway, true)),
      ),
    );
  const notBefore = sql`json_extract(${job.parameters}, '$.notBefore')`;
  const isAtDns = exists(
    database
      .select({ id: jobStep.id })
      .from(jobStep)
      .where(
        and(
          eq(jobStep.jobId, job.id),
          eq(jobStep.key, 'wait_for_dns'),
          inArray(jobStep.status, ['pending', 'running']),
        ),
      ),
  );
  const isAnotherLooking = (atSameThing: SQL) =>
    exists(
      database
        .select({ id: job.id })
        .from(job)
        .where(and(isHeldByWorker(database), isNotNull(notBefore), eq(job.type, 'point_name'), atSameThing)),
    );
  const isPlaceTaken = and(
    eq(job.type, 'point_name'),
    or(and(isAtDns, isAnotherLooking(isAtDns)), and(not(isAtDns), isAnotherLooking(not(isAtDns)))),
  );
  const next = database
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.status, 'queued'),
        inArray(job.type, [...knownTypes]),
        not(isUpdateRunning),
        or(isNull(notBefore), and(sql`${notBefore} <= ${now.getTime()}`, not(sql`(${isPlaceTaken})`))),
        or(
          isNull(job.machineId),
          and(notInArray(job.machineId, busyMachines), notInArray(job.machineId, besideGateway)),
        ),
      ),
    )
    .orderBy(asc(sql`coalesce(${notBefore}, ${job.createdAt})`), asc(job.createdAt), asc(job.id))
    .limit(1);
  return database
    .update(job)
    .set({
      status: 'running',
      // One that looks again has been under way since its first time.
      startedAt: sql`iif(${notBefore} is null, ${sql.param(now, job.startedAt)}, ${job.startedAt})`,
      finishedAt: null,
    })
    .where(eq(job.id, sql`(${next})`))
    .returning()
    .get();
}

/**
 * Ends what was running when the last worker stopped, or puts it back in the queue, and calls `onEnd` for each job. Only for
 * the start of the worker: there is one worker, so nothing can be running yet. Without this, such a job would block its machine for ever.
 */
export function endInterruptedJobs(database: Database, onEnd: (transaction: Transaction, ended: Job) => void): number {
  return database.transaction(
    (transaction) => {
      const interrupted = transaction.select().from(job).where(isHeldByWorker(transaction)).all();
      // One with a time to look again has made its changes, and only waits. Updates of several machines still have some to make.
      const outdated = transaction
        .select()
        .from(job)
        .where(
          and(
            eq(job.status, 'queued'),
            or(
              eq(job.type, 'update_machines'),
              and(
                sql`json_extract(${job.parameters}, '$.timesContinued') is not null`,
                sql`json_extract(${job.parameters}, '$.notBefore') is null`,
              ),
            ),
          ),
        )
        .all()
        .filter((row) => !mayGoOn(row));
      transaction
        .update(jobStep)
        .set({ status: 'failed', finishedAt: new Date(), error: interruptedNote })
        .where(eq(jobStep.status, 'running'))
        .run();
      for (const row of interrupted) {
        // A job that was cancelled stays cancelled.
        onEnd(transaction, row.status === 'running' ? settleInterruptedJob(transaction, row) : row);
      }
      // They were put back when the last worker stopped in good order, and that was too long ago.
      for (const { id } of outdated) onEnd(transaction, endInterruptedJob(transaction, id));
      return interrupted.length + outdated.length;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Jobs that go on by themselves when the worker starts. One of them can stop between two records of a name, which then sends
 * some visitors to one machine and some to another. Going on is safe: each record is compared with what is in DNS first.
 */
const continuedTypes: readonly string[] = ['change_records', 'point_name'];
/** A job that itself ends the worker must not do so for ever. */
const mostContinuations = 3;
/** After that the owner decides. The database can also be a backup from before the change was finished. */
const longestInterruptionMilliseconds = 60 * 60 * 1000;

const isRecent = ({ startedAt }: Pick<Job, 'startedAt'>) =>
  Date.now() - (startedAt?.getTime() ?? 0) < longestInterruptionMilliseconds;

function mayGoOn(row: Job): boolean {
  const { updateRun, restartUntil } = jobParametersSchema.safeParse(row.parameters).data ?? {};
  // It takes hours, and looks every few seconds while the worker runs.
  if (updateRun) return Date.now() - updateRun.lookedAt < longestInterruptionMilliseconds;
  // It looks itself whether its window is still open.
  if (restartUntil !== undefined) return true;
  return continuedTypes.includes(row.type) && isRecent(row);
}

/** False when the owner has to decide. */
function continueJob(transaction: Transaction, row: Job): boolean {
  const { id } = row;
  const parsed = jobParametersSchema.safeParse(row.parameters);
  if (!mayGoOn(row) || !parsed.success) return false;
  const { timesContinued = 0, notBefore: _, silentLooks: _looks, rightSince: _since, ...parameters } = parsed.data;
  if (timesContinued >= mostContinuations) return false;
  transaction
    .update(jobStep)
    .set({
      status: 'pending',
      error: null,
      startedAt: null,
      finishedAt: null,
      output: sql`${jobStep.output} || ${`${continuedNote}\n`}`,
    })
    .where(and(eq(jobStep.jobId, id), eq(jobStep.error, interruptedNote)))
    .run();
  transaction
    .update(job)
    .set({ status: 'queued', queuedAt: new Date(), parameters: { ...parameters, timesContinued: timesContinued + 1 } })
    .where(eq(job.id, id))
    .run();
  return true;
}

/** Puts a job that must not stay half done back in the queue, and ends any other one. */
export function settleInterruptedJob(database: Transaction, row: Job): Job {
  const hasFailed = database
    .select({ error: jobStep.error })
    .from(jobStep)
    .where(and(eq(jobStep.jobId, row.id), eq(jobStep.status, 'failed')))
    .all()
    .some(({ error }) => error !== interruptedNote);
  const isLeft = database
    .select({ id: jobStep.id })
    .from(jobStep)
    .where(and(eq(jobStep.jobId, row.id), notInArray(jobStep.status, ['succeeded', 'skipped'])))
    .get();
  if (!hasFailed && isLeft && continueJob(database, row)) return { ...row, status: 'queued' };
  return endInterruptedJob(database, row.id);
}

/** Also marks the next step when the worker stopped between two steps, so that the page can say why the job ended. */
function endInterruptedJob(database: Transaction, jobId: string): Job {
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
