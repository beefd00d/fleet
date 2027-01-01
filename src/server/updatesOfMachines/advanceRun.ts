import { and, desc, eq, gte } from 'drizzle-orm';
import { checkDefinitions } from '../../shared';
import { describeFindings, listOpenFindings } from '../checks/openFindings';
import type { Reader, Transaction } from '../database/connection';
import { job, jobStep, scheduleRun } from '../database/schema';
import { queueUpdates } from '../jobs/changeJobs';
import type { UpdateRunProgress } from '../jobs/jobParameters';
import { hasJobAhead } from '../jobs/runningJobs';
import { readMonitoring } from '../machines/monitoring';
import type { AccessSettings } from '../ssh/access';
import { listDownMonitors, listUnsureMonitors } from '../uptime/readUptime';
import { findUpdatesProblem } from './findUpdatesProblem';
import { findSiblingAtWork, findSiblingAway, nameOf } from './siblings';

const minute = 60_000;
/** The first machine shows whether the updates are good, before any other gets them. */
const watchMilliseconds = 10 * minute;
/** Tailscale is read every 5 minutes, so a machine that has just restarted can still count as down. */
const longestSilenceMilliseconds = 10 * minute;
const longestCheckMilliseconds = 20 * minute;
/** Services need a moment to start, and a monitor is looked at each 30 seconds while it fails. */
const longestReturnMilliseconds = 4 * minute;
const longestTurnMilliseconds = 60 * minute;

type Entry = UpdateRunProgress['machines'][number];

export type RunLook =
  | { status: 'waiting'; note: string; run: UpdateRunProgress }
  | { status: 'ended'; problem: string | null; run: UpdateRunProgress };

interface Look {
  settings: AccessSettings;
  now: Date;
}

function isSilent(database: Reader, machineId: string): boolean {
  const status = readMonitoring(database, { machineId }).get(machineId);
  return !status || status.isDown || status.status === 'offline';
}

const listProblems = (database: Reader, machineId: string): string[] =>
  [...listOpenFindings(database, machineId), ...listDownMonitors(database, machineId)].map(({ id }) => id);

/** What the checks say against going on, or null. Findings of before, and about the updates themselves, are not new. */
function findNewProblem(database: Reader, { machineId, findings }: Entry): string | null {
  const added = listOpenFindings(database, machineId).filter(
    ({ id, key }) => !findings.includes(id) && checkDefinitions[key].area !== 'updates',
  );
  return added.length > 0 ? `These checks found a new problem: ${describeFindings(added)}` : null;
}

/** One look at the machine whose turn it is. Every look can start the next thing, and none waits. */
export function advanceRun(transaction: Transaction, run: UpdateRunProgress, look: Look): RunLook {
  const index = run.machines.findIndex(({ state }) => state !== 'done');
  const entry = run.machines[index];
  if (!entry) return { status: 'ended', problem: null, run };
  const change = (values: Partial<Entry>): UpdateRunProgress => ({
    ...run,
    lookedAt: look.now.getTime(),
    machines: run.machines.map((other, place) => (place === index ? { ...other, ...values } : other)),
  });
  const wait = (note: string, values: Partial<Entry> = {}): RunLook => ({
    status: 'waiting',
    note: `${entry.name}: ${note}`,
    run: change({ note, ...values }),
  });
  const fail = (problem: string): RunLook => ({
    status: 'ended',
    problem: `${entry.name}: ${problem}`,
    run: change({ state: 'failed', note: problem }),
  });
  const age = entry.since === null ? 0 : look.now.getTime() - entry.since;

  // The worker stopped after it had saved this and before the job ended.
  if (entry.state === 'failed') return fail(entry.note ?? 'Its updates failed');
  if (entry.state === 'waiting') return start();
  if (entry.state === 'installing') return followJob();
  return check();

  function start(): RunLook {
    const { machineId, name } = entry as Entry;
    const problem = findUpdatesProblem(transaction, machineId, look.settings);
    if (problem) return fail(problem);
    const sibling = findSiblingAtWork(transaction, machineId);
    const away = findSiblingAway(transaction, machineId, look.now, ['failed', 'cancelled']);
    const busy = sibling
      ? `Waiting for ${nameOf(sibling.name)}, which has the same main role and a job that can make it unavailable`
      : away
        ? `Waiting for a full check of ${nameOf(away.name)} after its restart. It has the same main role`
        : hasJobAhead(transaction, machineId)
          ? 'Waiting for another job on this machine'
          : null;
    if (busy) {
      if (age > longestTurnMilliseconds) return fail(`${busy}, for over an hour. Nothing was installed`);
      return wait(busy, { since: entry?.since ?? look.now.getTime() });
    }
    if (isSilent(transaction, machineId)) {
      if (age > longestSilenceMilliseconds) return fail('Monitoring gets no response from it. Nothing was installed');
      return wait('Waiting for a response to monitoring', { since: entry?.since ?? look.now.getTime() });
    }
    const before = { ...(entry as Entry), findings: listProblems(transaction, machineId) };
    const started = queueUpdates(
      transaction,
      { machineId, scope: run.scope },
      { actor: run.actor, settings: look.settings },
    );
    if (!started.ok) return fail(started.problem);
    return {
      status: 'waiting',
      note: `Installing on ${name}`,
      run: change({ state: 'installing', note: null, jobId: started.jobId, findings: before.findings, since: null }),
    };
  }

  function followJob(): RunLook {
    const { jobId } = entry as Entry;
    const child = jobId ? transaction.select().from(job).where(eq(job.id, jobId)).get() : undefined;
    if (!child) return fail('Its job no longer exists');
    if (child.status === 'queued' || child.status === 'running') return wait('Installing', { note: null });
    if (child.status === 'cancelled') return fail('Its job was cancelled');
    if (child.status === 'failed') {
      const step = transaction.select({ error: jobStep.error }).from(jobStep).where(eq(jobStep.jobId, child.id)).get();
      return fail(step?.error ?? 'Its job failed');
    }
    return wait('Installed. Waiting for the full check after it', {
      state: 'checking',
      since: child.finishedAt?.getTime() ?? look.now.getTime(),
    });
  }

  function check(): RunLook {
    const { machineId, since } = entry as Entry;
    const problem = findNewProblem(transaction, entry as Entry);
    if (problem) return fail(`${problem}, after the updates`);
    if (isSilent(transaction, machineId)) {
      if (age > longestSilenceMilliseconds) return fail('Monitoring gets no response from it after the updates');
      return wait('Installed. Waiting for a response to monitoring');
    }
    const down = listDownMonitors(transaction, machineId).filter(({ id }) => !(entry as Entry).findings.includes(id));
    if (down.length > 0) {
      const names = down.map(({ name }) => name).join(', ');
      if (age > longestReturnMilliseconds) return fail(`These monitors are down after the updates: ${names}`);
      return wait(`Installed. Waiting until these monitors are up again: ${names}`);
    }
    const unsure = listUnsureMonitors(transaction, machineId, new Date(since ?? 0));
    if (unsure.length > 0) {
      const names = [...new Set(unsure.map(({ name }) => name))].join(', ');
      if (age > longestReturnMilliseconds) return fail(`These monitors were not checked after the updates: ${names}`);
      return wait(`Installed. Waiting until these monitors were checked: ${names}`);
    }
    const fullCheck = transaction
      .select({ result: scheduleRun.result })
      .from(scheduleRun)
      .where(
        and(
          eq(scheduleRun.taskKey, 'full_check'),
          eq(scheduleRun.machineId, machineId),
          gte(scheduleRun.startedAt, new Date(since ?? 0)),
        ),
      )
      .orderBy(desc(scheduleRun.startedAt))
      .limit(1)
      .get();
    if (fullCheck?.result === 'failed') return fail('The full check after the updates failed');
    if (fullCheck?.result !== 'succeeded') {
      return age > longestCheckMilliseconds
        ? fail('There was no full check within 20 minutes after the updates')
        : wait('Installed. Waiting for the full check after it');
    }
    const isFirst = run.machines.every(({ state }) => state !== 'done');
    if (isFirst && age < watchMilliseconds) {
      return wait('Installed. Fleet monitors the first machine for 10 minutes before it continues');
    }
    const changed = change({ state: 'done', note: 'Installed, and the full check after it found nothing new' });
    return changed.machines.every(({ state }) => state === 'done')
      ? { status: 'ended', problem: null, run: changed }
      : { status: 'waiting', note: `${entry?.name} is done`, run: changed };
  }
}
