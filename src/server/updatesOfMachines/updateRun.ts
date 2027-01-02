import { and, desc, eq, gt, inArray, or } from 'drizzle-orm';
import { isLeftOut, listInterruptions, type UpdateRun, type UpdateRunPreview, type UpdateRunStart } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, updateState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import type { Job } from '../jobs/claimJob';
import { jobParametersSchema, type UpdateRunProgress } from '../jobs/jobParameters';
import { isHeldByWorker } from '../jobs/runningJobs';
import type { AccessSettings } from '../ssh/access';
import { findUpdatesProblem } from './findUpdatesProblem';

// The updates of several machines, one after the other. One job of the type `update_machines` starts a job for each machine.

const shownMilliseconds = 86_400_000;
const unnamed = 'A machine without a name';

const isGoing = (database: Reader) => or(inArray(job.status, ['queued', 'running']), isHeldByWorker(database));

export const readUpdateRun = ({ parameters }: Pick<Job, 'parameters'>): UpdateRunProgress | undefined =>
  jobParametersSchema.safeParse(parameters).data?.updateRun;

/** There is never more than one, because the machines come one at a time. */
export const findActiveRun = (database: Reader): Job | undefined =>
  database
    .select()
    .from(job)
    .where(and(eq(job.type, 'update_machines'), isGoing(database)))
    .get();

/** The machine that a run works on or watches now. */
export function findMachineOfRun(database: Reader): string | null {
  const active = findActiveRun(database);
  const machines = active ? readUpdateRun(active)?.machines : undefined;
  return machines?.find(({ state }) => state === 'installing' || state === 'checking')?.machineId ?? null;
}

const noFindings = { state: 'waiting', note: null, jobId: null, findings: [], since: null } as const;

/** Also for going on with a run that has ended: only what is done stays. */
export const startOver = (run: UpdateRunProgress): UpdateRunProgress => ({
  ...run,
  lookedAt: Date.now(),
  machines: run.machines.map((entry) => (entry.state === 'done' ? entry : { ...entry, ...noFindings, findings: [] })),
});

/** The one machine that Fleet must not update, with the reason, or null. */
export function findRunProblem(
  database: Reader,
  machines: readonly { machineId: string; name: string }[],
  settings: AccessSettings,
): string | null {
  for (const { machineId, name } of machines) {
    const problem = findUpdatesProblem(database, machineId, settings);
    if (problem) return `${name}: ${problem}. Deselect it`;
  }
  return null;
}

/** `order` has the machines as the page lists them. */
export function planRun(
  database: Reader,
  { machineIds, scope }: UpdateRunStart,
  { order, actor }: { order: readonly string[]; actor: string },
): UpdateRunProgress {
  const names = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .where(inArray(machine.id, machineIds))
      .all()
      .map(({ id, name }) => [id, name ?? unnamed]),
  );
  const placeOf = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return {
    scope,
    actor,
    lookedAt: Date.now(),
    machines: [...new Set(machineIds)]
      .toSorted((first, second) => placeOf(first) - placeOf(second))
      .map((machineId) => ({ machineId, name: names.get(machineId) ?? unnamed, ...noFindings, findings: [] })),
  };
}

export function describePreview(
  database: Reader,
  { scope, machines }: UpdateRunProgress,
  settings: AccessSettings,
): UpdateRunPreview {
  const ids = machines.map(({ machineId }) => machineId);
  const states = new Map(
    database
      .select({ machineId: updateState.machineId, packages: updateState.packages })
      .from(updateState)
      .where(inArray(updateState.machineId, ids))
      .all()
      .map(({ machineId, packages }) => [machineId, packages]),
  );
  return {
    problem: findRunProblem(database, machines, settings) ?? (findActiveRun(database) ? runIsGoing : null),
    machines: machines.map(({ machineId, name }) => {
      const wanted = (states.get(machineId) ?? [])
        .filter(({ isSecurity }) => scope === 'all' || isSecurity)
        .map((entry) => entry.name);
      const leftOut = scope === 'security' ? wanted.filter(isLeftOut) : [];
      const packages = wanted.filter((entry) => !leftOut.includes(entry));
      return { id: machineId, name, packages, leftOut, interruptions: listInterruptions(packages) };
    }),
  };
}

export const runIsGoing = 'Fleet is already updating several machines. Wait until that has finished, or cancel it';

/** Null for a job that is no such run. */
export function describeRun(database: Reader, row: Job): UpdateRun | null {
  const run = readUpdateRun(row);
  if (!run) return null;
  const isActive = Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.id, row.id), isGoing(database)))
      .get(),
  );
  const stateOf = ({ state }: UpdateRunProgress['machines'][number]) => {
    if (isActive || state === 'done' || state === 'failed') return state;
    return state === 'waiting' ? 'not_started' : 'cut_off';
  };
  return {
    jobId: row.id,
    isActive,
    startedAt: formatMoment(row.createdAt),
    scope: run.scope,
    machines: run.machines.map((entry) => ({
      id: entry.machineId,
      name: entry.name,
      state: stateOf(entry),
      note: entry.note,
      jobId: entry.jobId,
    })),
  };
}

/** For the page Updates: the one that goes on, or the last one while it is new. */
export function findShownRun(database: Reader, now: Date): UpdateRun | null {
  const row =
    findActiveRun(database) ??
    database
      .select()
      .from(job)
      .where(and(eq(job.type, 'update_machines'), gt(job.finishedAt, new Date(now.getTime() - shownMilliseconds))))
      .orderBy(desc(job.finishedAt))
      .limit(1)
      .get();
  return row ? describeRun(database, row) : null;
}
