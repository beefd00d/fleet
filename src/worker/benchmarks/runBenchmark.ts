import { setTimeout as wait } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { findSlowResults, needsRepetition } from '../../server/benchmarks/compareRuns';
import {
  describeLimit,
  findBenchmarkProblem,
  findDiskProblem,
  planNetwork,
  type NetworkPlan,
} from '../../server/benchmarks/findBenchmarkProblem';
import { longestWaitMilliseconds, queueNextNight, queueRepetition } from '../../server/benchmarks/queueBenchmark';
import {
  beginRun,
  endRun,
  findRunUnderWay,
  listComparedRuns,
  recordSkip,
  saveAnswer,
} from '../../server/benchmarks/runs';
import { readDailySteal } from '../../server/benchmarks/steal';
import { showText } from '../../server/checks/observation';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import type { Transaction } from '../../server/database/connection';
import { jobStep, machine } from '../../server/database/schema';
import { formatMoment } from '../../server/formatMoment';
import { interruptedNote, stoppedNote, type Job } from '../../server/jobs/claimJob';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { readMainRoleCode } from '../../server/machines/mainRole';
import { findMachineOfRun } from '../../server/updatesOfMachines/updateRun';
import {
  benchmarkCheckKey,
  isProxmoxNode,
  longestRunMinutes,
  longestTurnMinutes,
  type BenchmarkAnswer,
} from '../../shared';
import { runPlaybook } from '../ansible';
import { lookAgainIn, skipped, StepFailure, succeededWith, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn, runAsRoot, type WayIn } from '../setUpMachine/login';
import { runRoles } from '../setUpMachine/runRoles';
import { readVariables } from '../setUpMachine/variables';
import { askMachine } from '../updates/askMachine';
import { checkScript, isGone, lookScript, readBootId, readCheck, readLook, startScript, stopScript } from './onMachine';

const benchmarkTag = 'benchmark';
const waitMilliseconds = 30_000;
const lookMilliseconds = 5000;
/** The program ends by itself after 90 seconds without a look, so after this nothing of it runs any more. */
const longestSilenceMilliseconds = 2 * 60_000;
const longestRunMilliseconds = longestRunMinutes * 60_000;
const checkMilliseconds = 90_000;
/** Shorter than the time that Docker gives the worker to stop. */
const stopMilliseconds = 20_000;
const endsByItself =
  'Without contact to Fleet, the test ends there by itself within 2 minutes, and deletes its file and everything else it created';

/** The network is never judged, so a repeat of it would only use traffic. */
const networkOfRepetition: NetworkPlan = {
  isOn: false,
  reason: 'This run only shows whether a slow result was a one-off',
  isOwnersChoice: false,
};

/** One that gives no result holds the place until its time is over. */
const explainWaiting = `Fleet benchmarks one machine at a time, which takes about 5 minutes and rarely up to ${longestTurnMinutes}`;

type Beginning =
  | { state: 'started'; runId: string; network: NetworkPlan; isRepetition: boolean }
  | { state: 'waiting'; note: string }
  | { state: 'skipped'; reason: string };

/** Judges everything again, because hours can have passed since it was queued, and takes the only place in all of Fleet. */
function begin({ database, settings, job, startedAt }: JobContext): Beginning {
  const machineId = job.machineId ?? '';
  return database.transaction(
    (transaction): Beginning => {
      const { benchmark } = jobParametersSchema.parse(job.parameters);
      const trigger = benchmark?.trigger ?? 'manual';
      const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!target) return { state: 'skipped', reason: 'This machine no longer exists' };
      const skip = (reason: string): Beginning => {
        recordSkip(transaction, target, { trigger, reason });
        return { state: 'skipped', reason };
      };
      const problem = findBenchmarkProblem(transaction, machineId, settings) ?? findDiskProblem(transaction, machineId);
      if (problem) return skip(problem);
      const underWay = findRunUnderWay(transaction);
      const obstacle = underWay
        ? `the benchmark of ${underWay.machineName}${underWay.status ? ', which failed and may still be ending there' : ''}`
        : findMachineOfRun(transaction) === machineId
          ? 'the updates of this machine'
          : null;
      const until = benchmark?.until ?? startedAt.getTime() + longestWaitMilliseconds;
      if (Date.now() > until) {
        if (trigger === 'schedule') {
          queueNextNight(transaction, machineId, { settings, isRepetition: benchmark?.isRepetition ?? false });
        }
        return skip(
          `Its time ran out at ${formatMoment(new Date(until))}${obstacle ? `. It waited for ${obstacle}` : ''}`,
        );
      }
      if (obstacle)
        return { state: 'waiting', note: `Waiting for ${obstacle}${underWay ? `. ${explainWaiting}` : ''}` };
      const runId = beginRun(transaction, target, trigger);
      saveJobParameters(transaction, job.id, { benchmark: { ...benchmark, trigger, until, runId } });
      const isRepetition = benchmark?.isRepetition ?? false;
      const network = isRepetition ? networkOfRepetition : planNetwork(transaction, target);
      return { state: 'started', runId, network, isRepetition };
    },
    { behavior: 'immediate' },
  );
}

async function installTools(context: JobContext, wayIn: WayIn) {
  context.log('Installing fio and iperf3');
  if (!isProxmoxNode(readMainRoleCode(context.database, context.job.machineId ?? ''))) {
    await runRoles(context, benchmarkTag);
    return;
  }
  const variables = readVariables(context, wayIn.access);
  await runPlaybook(context, { ...wayIn, tags: [benchmarkTag], variables, playbook: 'proxmox.yml' });
}

/** Why it does not run now, or null when the machine is ready and has the programs. */
async function prepare(context: JobContext, wayIn: WayIn): Promise<string | null> {
  const look = async () => {
    const script = checkScript(context.settings);
    const { output, problems } = await runAsRoot(context, wayIn, { script, timeoutMilliseconds: checkMilliseconds });
    const check = readCheck(output);
    if (!check) throw new StepFailure(`The machine could not be checked. ${problems}`);
    return check;
  };
  const before = await look();
  if (before.isBusy) return 'A Fleet benchmark is still running on the machine';
  if (before.obstacle) return showText(before.obstacle);
  if (!before.isToolMissing) return null;
  await installTools(context, wayIn);
  if ((await look()).isToolMissing) throw new StepFailure('fio, iperf3 or openssl is missing on the machine');
  return null;
}

/** Shows the progress until there is a result. */
async function follow(
  context: JobContext,
  wayIn: WayIn,
  bootId: string | null,
): Promise<{ answer: BenchmarkAnswer } | { skipped: string }> {
  const until = Date.now() + longestRunMilliseconds;
  let lastAnswer = Date.now();
  let linesShown = 0;
  while (Date.now() < until) {
    await wait(lookMilliseconds, undefined, { signal: context.signal });
    const output = await askMachine(context, wayIn, lookScript);
    const look = output === null ? null : readLook(output);
    if (look?.isDamaged) throw new StepFailure('The machine returned a result that Fleet cannot read');
    if (!look) {
      if (Date.now() - lastAnswer < longestSilenceMilliseconds) continue;
      throw new StepFailure(`The machine has not responded for 2 minutes. ${endsByItself}`, 'no_answer');
    }
    lastAnswer = Date.now();
    look.state?.lines.slice(linesShown).forEach((line) => context.log(showText(line)));
    linesShown = Math.max(linesShown, look.state?.lines.length ?? 0);
    if (look.state?.result) return { answer: look.state.result };
    if (look.state?.skipped) return { skipped: showText(look.state.skipped) };
    if (!look.isRunning) {
      if (look.isStopping || (bootId && look.bootId && look.bootId !== bootId)) {
        throw new StepFailure(
          'The machine restarted or was shut down during the test. Nothing of the test is left there',
        );
      }
      throw new StepFailure(
        'The test ended on the machine without a result. The reason is in its journal, under fleet-benchmark',
      );
    }
  }
  throw new StepFailure('The test took longer than 15 minutes and was stopped');
}

/** Also after a cancel and while the worker stops, so with a time limit of its own. */
async function stop(context: JobContext, wayIn: WayIn) {
  const signal = AbortSignal.timeout(stopMilliseconds);
  const output = await askMachine({ ...context, signal }, wayIn, stopScript).catch(() => null);
  context.log(isGone(output) ? 'The test has ended, and nothing of it is left on the machine' : endsByItself);
}

/** Gives what has no result, or null. */
async function save(
  context: JobContext,
  { runId, network, isRepetition }: Extract<Beginning, { state: 'started' }>,
  answer: BenchmarkAnswer,
): Promise<string | null> {
  const { settings, job } = context;
  const machineId = job.machineId ?? '';
  let missing: string | null = null;
  await saveFinding(context, (transaction) => {
    const networkNote = network.isOn ? null : network.reason;
    missing = saveAnswer(transaction, runId, answer, {
      networkNote,
      dailyStealPercent: readDailySteal(transaction, machineId),
    });
    const current = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
    if (!current) return;
    const runs = listComparedRuns(transaction, machineId);
    const subject = readSubject(transaction, settings, {
      machine: current,
      audit: { problem: 'Only the speed was measured' },
      outside: { answers: [], problems: [], notChecked: [] },
      slowResults: findSlowResults(runs),
      now: new Date(),
    });
    saveResults(transaction, subject, { keys: [benchmarkCheckKey] });
    // One repeat at most. With eight values, one of them is often slow by chance, and the repeats would never end.
    if (isRepetition || !needsRepetition(runs)) return;
    context.log('Something was slower than usual for the first time. Fleet runs the benchmark again the next day');
    queueRepetition(transaction, machineId, settings);
  });
  return missing;
}

const measure: Step = async (context) => {
  const beginning = begin(context);
  if (beginning.state === 'waiting') return lookAgainIn(waitMilliseconds, beginning.note);
  if (beginning.state === 'skipped') return skipped(beginning.reason);
  const { runId, network } = beginning;
  const skip = async (skipReason: string) => {
    await saveFinding(context, (transaction) => endRun(transaction, runId, { status: 'skipped', skipReason }));
    return skipped(skipReason);
  };
  const wayIn = openWayIn(context);
  const obstacle = await prepare(context, wayIn);
  if (obstacle) return skip(obstacle);
  context.log(network.isOn ? describeLimit(network) : `Without the network: ${network.reason}`);
  const plan = { network: network.isOn ? { limitBytes: network.limitBytes, places: network.places } : null };
  try {
    const { output, problems } = await runAsRoot(context, wayIn, { script: startScript(context.settings, plan) });
    if (output.includes('state=busy')) return await skip('A Fleet benchmark is still running on the machine');
    if (!output.includes('state=started')) throw new StepFailure(`The test could not be started. ${problems}`);
    const outcome = await follow(context, wayIn, readBootId(output));
    if ('skipped' in outcome) return await skip(outcome.skipped);
    const missing = await save(context, beginning, outcome.answer);
    if (missing) throw new StepFailure(missing);
  } finally {
    await stop(context, wayIn);
  }
  return succeededWith("Done. The results are on the machine's Benchmarks tab");
};

/** Without this its row would keep every other benchmark waiting for ever. */
function end(transaction: Transaction, { id, parameters }: Job) {
  const runId = jobParametersSchema.safeParse(parameters).data?.benchmark?.runId;
  if (!runId) return;
  const step = transaction
    .select({ error: jobStep.error })
    .from(jobStep)
    .where(and(eq(jobStep.jobId, id), eq(jobStep.key, 'run_benchmark')))
    .get();
  const reason = step?.error === interruptedNote ? stoppedNote : step?.error;
  endRun(transaction, runId, { status: 'failed', skipReason: reason ?? null });
}

export const runBenchmark = { steps: { run_benchmark: measure }, end };
