import { eq } from 'drizzle-orm';
import type { Database, Reader, Transaction } from '../../server/database/connection';
import { jobStep, machine, updateState } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import type { Job } from '../../server/jobs/claimJob';
import { jobParametersSchema, saveJobParameters, type RestartMark } from '../../server/jobs/jobParameters';
import { notify } from '../../server/notifications/notify';
import { showText } from '../../server/checks/observation';
import { findRestartRefusal, findRestartWait, isCheckAhead } from '../../server/updatesOfMachines/automaticRestart';
import { findRestartProblem, findUpdatesProblem } from '../../server/updatesOfMachines/findUpdatesProblem';
import { readSchedule } from '../../server/schedules/schedules';
import { findOpenWindowEnd } from '../../server/schedules/timing';
import type { WorkerSettings } from '../../server/settings';
import { notSeenBack } from '../../server/jobs/changeJobs';
import type { StepResult } from '../../shared';
import { lookAgainIn, skipped, StepFailure, succeeded, succeededWith, type JobContext, type Step } from '../jobContext';
import { openWayIn, runAsRoot, type WayIn } from '../setUpMachine/login';
import { describeOpening, readOpening } from './askAboutSsh';
import { askMachine, askUntil } from './askMachine';
import { listRunning, proveServicesRun } from './runningServices';

const pauseMilliseconds = 5000;
/** While something is in the way of a restart in its window. */
const windowPauseMilliseconds = 30_000;
const longestRestartMilliseconds = 15 * 60_000;

/** Asked with a short wait, so that the answer gets here before the connection ends. */
const restartScript = (settings: WorkerSettings) => `
set -eu
for unit in fleet-updates apt-daily apt-daily-upgrade; do
  case "$(systemctl show --property ActiveState --value $unit.service)" in inactive | failed) ;; *) echo state=busy; exit 0 ;; esac
done
python3 - << 'END' || { echo state=busy; exit 0; }
import fcntl
with open("/var/lib/dpkg/lock-frontend", "a") as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
END
${readOpening(settings, 'start')}
if [ -n "$opening" ]; then echo state=refused; echo "opening=$opening"; exit 0; fi
echo "boot=$(cat /proc/sys/kernel/random/boot_id)"
systemd-run --quiet --on-active=2 --timer-property=AccuracySec=100ms systemctl reboot
echo state=restarting
`;
const bootScript = 'echo "boot=$(cat /proc/sys/kernel/random/boot_id)"\n';
/** Why the machine itself refused, or null. */
function readRefusal(output: string): string | null {
  const opening = /^opening=(.*)$/m.exec(output)?.[1];
  return opening === undefined ? null : `UFW loads its files when the machine starts, and ${describeOpening(opening)}`;
}
const readBoot = (output: string | null) => /^boot=([0-9a-f-]+)$/m.exec(output ?? '')?.[1] ?? null;

const neverBack = "The machine has not come back after 15 minutes. Check it in the provider's console";

/** For a restart that the owner asked for. */
async function restartNow(context: JobContext): Promise<StepResult> {
  const { database, job, settings } = context;
  const machineId = job.machineId ?? '';
  const problem = findUpdatesProblem(database, machineId, settings) ?? findRestartProblem(database, machineId);
  if (problem) throw new StepFailure(problem);
  const wayIn = openWayIn(context);
  const before = await listRunning(context, wayIn);
  const { output, problems } = await runAsRoot(context, wayIn, { script: restartScript(settings) });
  if (output.includes('state=busy')) {
    throw new StepFailure('Packages are being installed on the machine, so Fleet did not restart it. Try again later');
  }
  const refusal = readRefusal(output);
  if (refusal) throw new StepFailure(`Fleet did not restart the machine. ${refusal}`);
  const oldBoot = readBoot(output);
  if (!output.includes('state=restarting') || !oldBoot) {
    throw new StepFailure(`The machine could not be restarted. ${problems}`);
  }
  await waitForReturn(context, wayIn, { oldBoot, until: Date.now() + longestRestartMilliseconds });
  await proveServicesRun(context, wayIn, before, 'The machine has restarted');
  return succeeded;
}

async function waitForReturn(
  context: JobContext,
  wayIn: WayIn,
  { oldBoot, until }: { oldBoot: string; until: number },
) {
  context.log('The machine is restarting. Waiting until it responds again');
  let lastBoot = null as string | null;
  const newBoot = await askUntil(
    context,
    async () => {
      lastBoot = readBoot(await askMachine(context, wayIn, bootScript));
      return lastBoot === oldBoot ? null : lastBoot;
    },
    { pauseMilliseconds, until },
  );
  if (!newBoot) {
    throw lastBoot
      ? new StepFailure('The machine responds, but it did not restart within 15 minutes. Check it')
      : new StepFailure(neverBack, 'no_answer');
  }
  context.log('The machine has restarted and responds');
}

/**
 * For a restart in the window of the machine. While something is in its way it looks again and again until the window ends, without a place
 * in the meantime. What it knows of the machine is saved before the restart, so a worker that starts again only waits for the return.
 */
async function restartInWindow(context: JobContext, until: number): Promise<StepResult> {
  const { database, job, log, settings } = context;
  const machineId = job.machineId ?? '';
  let mark = jobParametersSchema.parse(job.parameters).restart;
  const wayIn = openWayIn(context);
  if (!mark) {
    const obstacle = findObstacle(database);
    if (obstacle) return obstacle;
    const before = await listRunning(context, wayIn);
    const facts = await askMachine(context, wayIn, `${bootScript}echo "uptime=$(cut -d . -f 1 /proc/uptime)"\n`);
    const boot = readBoot(facts);
    const uptime = /^uptime=(\d+)$/m.exec(facts ?? '')?.[1];
    if (!boot || !uptime) throw new StepFailure('The machine did not respond, so Fleet did not restart it');
    const bootedAt = Date.now() - Number(uptime) * 1000;
    const found: RestartMark = { sentAt: Date.now(), boot, running: [...before], isBack: false };
    // Asked again in the change that tells the others, so that no two with the same main role go away together.
    const lateObstacle = database.transaction(
      (transaction) => {
        const late = hasBootedSinceCheck(transaction, machineId, bootedAt)
          ? skipped('Not restarted. It has restarted since the last full check')
          : findObstacle(transaction);
        if (!late) saveJobParameters(transaction, job.id, { restart: found });
        return late;
      },
      { behavior: 'immediate' },
    );
    if (lateObstacle) return lateObstacle;
    const obstacleThere = await askForRestart();
    if (obstacleThere) {
      saveMark(database, job.id, undefined);
      return obstacleThere;
    }
    mark = found;
  }
  if (!mark.isBack) {
    await waitForReturn(context, wayIn, { oldBoot: mark.boot, until: mark.sentAt + longestRestartMilliseconds });
    database.transaction(
      (transaction) => {
        saveJobParameters(transaction, job.id, { restart: { ...mark, isBack: true } });
        recordRestart(transaction, machineId, 'Restarted in its window, because its updates needed it');
      },
      { behavior: 'immediate' },
    );
  }
  await proveServicesRun(context, wayIn, new Set(mark.running), 'The machine has restarted');
  return succeededWith('Restarted in its window');

  /** A connection that ends here can have ended because of the restart, so only the next answer of the machine tells. */
  async function askForRestart(): Promise<StepResult | null> {
    try {
      const { output, problems } = await runAsRoot(context, wayIn, { script: restartScript(settings) });
      if (problems) log(problems);
      if (output.includes('state=busy')) {
        return lookAgainIn(windowPauseMilliseconds, 'Waiting until the machine has installed its packages');
      }
      const refusal = readRefusal(output);
      return refusal === null ? null : skipped(`Not restarted. ${refusal}`);
    } catch (error) {
      if (context.signal.aborted || !(error instanceof StepFailure)) throw error;
      log(error.message);
      return null;
    }
  }

  function findObstacle(reader: Reader): StepResult | null {
    if (Date.now() >= until) return skipped('Not restarted, because the window has closed');
    // A check that is about to look can still change what else is asked here.
    const refusal = isCheckAhead(reader, machineId) ? null : findRestartRefusal(reader, machineId, settings);
    if (refusal) return skipped(`Not restarted. ${refusal}`);
    // The owner can have moved the window since the job was queued.
    if (!findOpenWindowEnd(readSchedule(reader, 'restart_window', machineId), new Date())) {
      return skipped('Not restarted, because the window was changed and is closed now');
    }
    const obstacle = findRestartWait(reader, machineId, new Date());
    return obstacle === null ? null : lookAgainIn(windowPauseMilliseconds, obstacle);
  }
}

const saveMark = (database: Database, jobId: string, mark: RestartMark | undefined) =>
  database.transaction((transaction) => saveJobParameters(transaction, jobId, { restart: mark }), {
    behavior: 'immediate',
  });

/** Then the check does not say whether it still needs one. */
function hasBootedSinceCheck(database: Reader, machineId: string, bootedAt: number): boolean {
  const state = database
    .select({ checkedAt: updateState.checkedAt })
    .from(updateState)
    .where(eq(updateState.machineId, machineId))
    .get();
  return !state?.checkedAt || bootedAt > state.checkedAt.getTime();
}

const recordRestart = (transaction: Transaction, machineId: string | null, message: string) =>
  recordEvent(transaction, { machineId, type: 'machine_restarted', message, actor: 'fleet' });

/** Nobody asked for this restart, so nobody would look whether it went well. */
function tellAboutRestart(transaction: Transaction, { id, machineId, status, parameters }: Job) {
  const { restart: mark, restartUntil, failureReason } = jobParametersSchema.safeParse(parameters).data ?? {};
  if (!mark || !restartUntil || (status !== 'failed' && status !== 'cancelled')) return;
  if (!mark.isBack) {
    recordRestart(transaction, machineId, notSeenBack);
  }
  if (status === 'cancelled') return;
  const target = machineId
    ? transaction.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()
    : undefined;
  const step = transaction.select({ error: jobStep.error }).from(jobStep).where(eq(jobStep.jobId, id)).get();
  const notBack = failureReason === 'no_answer' ? 'not back after its restart' : 'did not restart in its window';
  notify(transaction, {
    dedupeKey: `restart:${id}`,
    kind: 'finding',
    severity: 'critical',
    machineId,
    title: `${showText(target?.name ?? 'A machine')}: ${mark.isBack ? 'not everything is running after its restart' : notBack}`,
    body: `Fleet told it to restart in its window. ${showText(step?.error ?? 'The job has the reason')}`,
  });
}

const restart: Step = (context) => {
  const { restartUntil } = jobParametersSchema.parse(context.job.parameters);
  return restartUntil === undefined ? restartNow(context) : restartInWindow(context, restartUntil);
};

export const restartMachine = { steps: { restart_machine: restart }, end: tellAboutRestart };
