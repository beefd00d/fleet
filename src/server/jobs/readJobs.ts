import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  describeTemporaryKey,
  isTrueNasJob,
  jobStepTitles,
  jobTitles,
  jobTypes,
  type JobLog,
  type JobLogLine,
  type JobPage,
  type JobStepKey,
  type JobStepState,
  type JobSummary,
  type JobType,
  type ServiceCheck,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { domain, job, jobStep, machine } from '../database/schema';
import { readMove } from '../dns/history';
import { formatMoment } from '../formatMoment';
import { countRefusedLogins } from '../ssh/access';
import { describeRun } from '../updatesOfMachines/updateRun';
import { needsLogin } from './changeJobs';
import { interruptedNote, stoppedNote, type Job } from './claimJob';
import { isLoginLeft } from '../secrets/queuedLogins';
import { jobParametersSchema } from './jobParameters';

const jobsShown = 50;

type Step = Pick<typeof jobStep.$inferSelect, 'key' | 'status' | 'error' | 'startedAt' | 'finishedAt'>;

const stateOfStep = ({ status, error }: Step): JobStepState =>
  status === 'failed' && error === interruptedNote ? 'interrupted' : status;

function summarize({ id, type, status, createdAt, finishedAt }: Job, isInterrupted: boolean): JobSummary {
  return {
    id,
    type: type as JobType,
    title: jobTitles[type as JobType],
    state: status === 'failed' && isInterrupted ? 'interrupted' : status,
    createdAt: formatMoment(createdAt),
    finishedAt: finishedAt && formatMoment(finishedAt),
  };
}

interface ReaderSettings {
  FLEET_DATA_DIRECTORY: string;
  FLEET_ADMIN_USER?: string | undefined;
}

function describeKeyLeft(row: Job, settings: ReaderSettings): JobPage['temporaryKey'] {
  const trueNas = jobParametersSchema.safeParse(row.parameters).data?.trueNas;
  // Without a user only the certificate was read, and Fleet got no key.
  if (!isTrueNasJob(row.type) || !trueNas?.username) return null;
  const { temporaryKey = null, keyName = null } = trueNas;
  return {
    isGone: temporaryKey === 'dead',
    text: describeTemporaryKey(temporaryKey, { name: keyName, isCopyLeft: isLoginLeft(settings, row) }),
  };
}

/** What a job went on without, which its state does not say. */
const describeWithoutSteps = ({ parameters }: Job): JobPage['withoutSteps'] =>
  Object.entries(jobParametersSchema.safeParse(parameters).data?.optionalStepProblems ?? {}).map(([key, problem]) => ({
    key,
    title: key in jobStepTitles ? jobStepTitles[key as JobStepKey] : key,
    problem,
  }));

const isKnownType = ({ type }: Job) => (jobTypes as readonly string[]).includes(type);

export function listMachineJobs(database: Database, machineId: string): JobSummary[] {
  const jobs = database
    .select()
    .from(job)
    .where(eq(job.machineId, machineId))
    .orderBy(desc(job.createdAt))
    .limit(jobsShown)
    .all()
    .filter(isKnownType);
  const interrupted = database
    .select({ jobId: jobStep.jobId })
    .from(jobStep)
    .where(
      and(
        eq(jobStep.error, interruptedNote),
        inArray(
          jobStep.jobId,
          jobs.map(({ id }) => id),
        ),
      ),
    )
    .all()
    .map(({ jobId }) => jobId);
  return jobs.map((row) => summarize(row, interrupted.includes(row.id)));
}

const readSteps = (database: Reader, jobId: string) =>
  database
    .select({
      key: jobStep.key,
      status: jobStep.status,
      error: jobStep.error,
      startedAt: jobStep.startedAt,
      finishedAt: jobStep.finishedAt,
    })
    .from(jobStep)
    .where(eq(jobStep.jobId, jobId))
    .orderBy(asc(jobStep.order))
    .all();

function listDomainNames(database: Reader, { parameters }: Job): string[] {
  const { save, check } = jobParametersSchema.safeParse(parameters).data ?? {};
  const domainIds = [...(save?.changes ?? []), ...(check ? [check] : [])].map(({ domainId }) => domainId);
  return database
    .select({ name: domain.name })
    .from(domain)
    .where(inArray(domain.id, domainIds))
    .orderBy(asc(domain.name))
    .all()
    .map(({ name }) => name);
}

/** What a job `check_service` found. Null while it runs, or when it gave no answer. */
export function readServiceCheck(database: Reader, jobId: string): ServiceCheck | null {
  const row = database.select({ parameters: job.parameters }).from(job).where(eq(job.id, jobId)).get();
  return jobParametersSchema.safeParse(row?.parameters).data?.checkResult ?? null;
}

/** A job of TrueNAS needs the temporary key once more, and the run of a benchmark is saved as it was. */
const canStartAgain = (type: string) => !isTrueNasJob(type) && type !== 'run_benchmark';

export function readJob(database: Database, jobId: string, settings: ReaderSettings): JobPage | null {
  // One moment for all of it, so that the page never sees a job that ended with a step that still runs.
  return database.transaction((transaction) => {
    const row = transaction
      .select({ job, machineName: machine.name })
      .from(job)
      .leftJoin(machine, eq(job.machineId, machine.id))
      .where(eq(job.id, jobId))
      .get();
    if (!row || !isKnownType(row.job)) return null;
    const { status, machineId, parameters } = row.job;
    const steps = readSteps(transaction, jobId);
    // It waits for something outside and looks again soon, which is no waiting for its turn.
    const isLookingAgain = status === 'queued' && steps.some((step) => step.status === 'pending' && step.startedAt);
    const save = jobParametersSchema.safeParse(parameters).data?.save;
    const isWaitingOrRunning = status === 'queued' || status === 'running';
    const isActive = isWaitingOrRunning || steps.some((step) => step.status === 'running');
    return {
      ...summarize(
        row.job,
        steps.some((step) => stateOfStep(step) === 'interrupted'),
      ),
      ...(isLookingAgain && { state: 'running' as const }),
      machineId,
      machineName: row.machineName,
      move: save && row.job.type === 'point_name' ? readMove(transaction, save.saveId) : null,
      steps: steps.map((step) => ({
        key: step.key,
        title: step.key in jobStepTitles ? jobStepTitles[step.key as JobStepKey] : step.key,
        state: isLookingAgain && step.startedAt && step.status === 'pending' ? 'running' : stateOfStep(step),
        note: !canStartAgain(row.job.type) && step.error === interruptedNote ? stoppedNote : step.error,
        startedAt: step.startedAt && formatMoment(step.startedAt),
        finishedAt: step.finishedAt && formatMoment(step.finishedAt),
      })),
      domainNames: listDomainNames(transaction, row.job),
      isActive,
      canCancel: isWaitingOrRunning,
      canRunAgain:
        !isActive && canStartAgain(row.job.type) && !(row.job.type === 'update_machines' && status === 'succeeded'),
      updateRun: describeRun(transaction, row.job),
      failureReason:
        status === 'failed' ? (jobParametersSchema.safeParse(parameters).data?.failureReason ?? null) : null,
      needsLogin: needsLogin(transaction, row.job, settings.FLEET_ADMIN_USER),
      refusedLogins: machineId ? countRefusedLogins(transaction, machineId) : 0,
      withoutSteps: status === 'succeeded' ? describeWithoutSteps(row.job) : [],
      temporaryKey: isActive ? null : describeKeyLeft(row.job, settings),
    };
  });
}

const cursorSeparator = '.';
/** In one answer. The web process writes it into a page several times over, and has little memory for many pages at once. */
const mostLogCharacters = 500_000;
/** A line without text needs room too. */
const mostLogLines = 10_000;

/**
 * The lines after a cursor, which holds how much of each step was read. The steps are counted one by one, because a
 * job that runs again adds to a step that was read already.
 */
export function readJobLog(database: Database, jobId: string, after: string | null): JobLog {
  const alreadyRead = (after ?? '').split(cursorSeparator).map(Number);
  // One moment for all steps, although each is read alone: together they can be many megabytes.
  return database.transaction((transaction) => {
    const steps = transaction
      .select({ id: jobStep.id, key: jobStep.key, order: jobStep.order })
      .from(jobStep)
      .where(eq(jobStep.jobId, jobId))
      .orderBy(asc(jobStep.order))
      .all();
    const lines: JobLogLine[] = [];
    let room = mostLogCharacters;
    let hasMore = false;
    const cursor = steps.map(({ id, key, order }) => {
      const start = alreadyRead[order] ?? 0;
      if (hasMore) return start;
      // SQLite counts characters in another way than JavaScript, so only SQLite cuts.
      const text =
        transaction
          .select({ text: sql<string>`substr(${jobStep.output}, ${start} + 1, ${room + 1})` })
          .from(jobStep)
          .where(eq(jobStep.id, id))
          .get()?.text ?? '';
      // Every line ends with a line break, so only a text that was cut has a rest without one.
      const whole = text.split('\n').slice(0, -1);
      const taken = whole.slice(0, mostLogLines - lines.length);
      hasMore = countCharacters(text) > room || taken.length < whole.length;
      taken.forEach((line) => lines.push({ stepKey: key, text: line }));
      const length = countCharacters(taken.join('\n')) + Math.min(taken.length, 1);
      room -= length;
      return start + length;
    });
    return { lines, cursor: cursor.join(cursorSeparator) || '0', hasMore };
  });
}

/** As SQLite counts them: a character outside of the basic plane is one, and two in the length of a string. */
function countCharacters(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}
