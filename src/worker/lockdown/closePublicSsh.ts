import { setTimeout as wait } from 'node:timers/promises';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { jobStep, machine, machineAddress } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { interruptedNote } from '../../server/jobs/claimJob';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { describeError } from '../../server/log';
import { describeAddress } from '../../server/machines/addressScope';
import { fleetSshPort, listAccess, markUnreachable, type Access } from '../../server/ssh/access';
import { forgetLockdownState, saveLockdownState, type LockdownState } from '../../server/ssh/lockdownState';
import { findLockdownProblem, findTailnetAccess } from '../../server/ssh/publicSsh';
import { defaultSshPort } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { cancelledNote } from '../runJob';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { proveTailnetLogin } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';
import { probePort, writeSshFiles, type PortAnswer } from '../ssh';
import { readUndoState, readUndoStateFromAnywhere, type UndoState } from './undoState';

const confirmCommand = 'sudo -n /usr/local/sbin/fleet-rollback confirm lockdown';
/** The least that the role `lockdown` accepts. It has to cover Tailscale's start and one login. */
const undoMinutes = 5;
/** `lockdown_apply_minutes` of the role: how long the undo waits while the changes are made. */
const longestUndoMinutes = 15;
/** The machine can restart in between, which begins the wait again. */
const watchMilliseconds = (longestUndoMinutes + undoMinutes) * 60_000;
const lookAgainMilliseconds = 15_000;
const secondsPerMinute = 60;

/** The step of a setup. Skipped where public SSH has to stay, because that is no failure of the setup. */
export const lockDownNewMachine: Step = async (context) => {
  const { database, job, settings } = context;
  const target = readTarget(context);
  if (target.hosting === 'home') {
    return skipped(
      'Off for a machine at home: the router blocks the internet, and SSH at home is a way back in. You can close it on the page of the machine',
    );
  }
  const access = findTailnetAccess(database, job.machineId ?? '', settings.FLEET_ADMIN_USER);
  if (!access) {
    return skipped('The machine is not on the tailnet, so public SSH stays open. It is the only way in');
  }
  // A machine that was active before may have work on it, and only the owner can allow a restart then.
  await closePublicSsh(context, access, { mayRestart: target.lifecycle === 'bootstrapping' });
  return succeeded;
};

/** The job of its own, for a machine that is set up already. */
export const lockDownMachine: Step = async (context) => {
  const { database, job, settings } = context;
  const machineId = job.machineId ?? '';
  const problem = findLockdownProblem(database, machineId, settings);
  const access = findTailnetAccess(database, machineId, settings.FLEET_ADMIN_USER);
  if (problem || !access) throw new StepFailure(problem ?? 'Fleet has no login over Tailscale on this machine');
  const { mayRestart = false } = jobParametersSchema.parse(job.parameters);
  await closePublicSsh(context, access, { mayRestart });
  return succeeded;
};

function readTarget({ database, job }: JobContext) {
  const target = database
    .select()
    .from(machine)
    .where(eq(machine.id, job.machineId ?? ''))
    .get();
  if (!target) throw new StepFailure('This machine no longer exists');
  return target;
}

/**
 * Closes SSH to the internet in the order that keeps a way in: two logins over the tailnet, the undo armed on the
 * machine, the change, another login, and only then the confirmation. Whatever fails or stops before that, nothing is
 * confirmed, and the machine goes back by itself.
 */
async function closePublicSsh(context: JobContext, access: Access, { mayRestart }: { mayRestart: boolean }) {
  const { database, log } = context;
  const { machineId, host } = access;
  const wayIn: WayIn = { access, files: writeSshFiles(context, access), sudoPassword: null };
  const before = await waitForEarlierUndo(context, wayIn);
  log('Two separate new logins over Tailscale have to work before anything is changed');
  await proveTailnetLogin(context, wayIn, host);
  await proveTailnetLogin(context, wayIn, host);
  const publicPorts = listPublicPorts(context);
  const answersBefore = await askPorts(context, publicPorts);
  explainPlan(context, mayRestart);
  // Until the machine has answered again, Fleet does not know.
  if (!before.lockdown.isLockedDown) forgetLockdownState(database, machineId);

  let lockdown: LockdownState;
  try {
    const variables = {
      ...readVariables(context),
      fleet_lockdown_reboot: mayRestart,
      fleet_rollback_minutes: undoMinutes,
    };
    await runPlaybook(context, { ...wayIn, tags: ['lockdown'], variables });
    log('Now the login that decides, over a new connection');
    await proveTailnetLogin(context, wayIn, host);
    lockdown = await confirm(context, wayIn, () => expectSilence(context, publicPorts, answersBefore));
  } catch (error) {
    if (context.signal.aborted) throw error;
    const outcome = await followUndo(context, wayIn, before);
    if (!outcome.confirmed) throw new StepFailure(`${endSentence(describeError(error))} ${outcome.sentence}`);
    log('The confirmation had reached the machine after all');
    lockdown = outcome.confirmed;
  }
  saveClosed(context, machineId, lockdown, before.lockdown);
}

/** An undo that waits belongs to a change that was cut off. It has to run first, because two changes cannot share one. */
async function waitForEarlierUndo(context: JobContext, wayIn: WayIn): Promise<UndoState> {
  const { log } = context;
  const state = await readUndoState(context, wayIn);
  if (!state.isArmed) return state;
  log(
    'An earlier change of the firewall or SSH on this machine was never confirmed, such as a lockdown that was cut off. ' +
      `The machine undoes it ${describeWait(state)}. Fleet waits for that and then starts again`,
  );
  const settled = await waitUntilSettled(context, wayIn);
  if (!settled) {
    throw new StepFailure(
      'An earlier change of the firewall or SSH is still waiting for its undo. "sudo fleet-rollback status" on the machine shows why',
    );
  }
  log(`The earlier change is undone${settled.lastUndoAt ? ` since ${settled.lastUndoAt}` : ''}`);
  return settled;
}

/** Null when an undo is still armed, or no login works, after the longest time that it can take. */
async function waitUntilSettled(context: JobContext, wayIn: WayIn): Promise<UndoState | null> {
  const until = Date.now() + watchMilliseconds;
  for (;;) {
    const state = await readUndoStateFromAnywhere(context, wayIn);
    if (state && !state.isArmed) return state;
    if (Date.now() + lookAgainMilliseconds > until) return null;
    await wait(lookAgainMilliseconds, undefined, { signal: context.signal });
  }
}

function explainPlan({ log }: JobContext, mayRestart: boolean) {
  log(
    'Before it changes anything, the machine saves its firewall and SSH settings and starts a timer that puts them back. ' +
      `The timer waits ${longestUndoMinutes} minutes while the changes are made and then ${undoMinutes} minutes for the ` +
      'login of Fleet. Only Fleet can cancel it. If Fleet stops or cannot log in, public SSH opens again by itself',
  );
  log(
    mayRestart
      ? 'The machine restarts once with the timer armed, to show that Tailscale comes back by itself'
      : 'The machine is not restarted, so nothing shows whether Tailscale comes back by itself after a restart',
  );
}

/**
 * Cancels the undo. Everything that has to be true is asked in `prove`, while the undo is still armed. Gives what the
 * machine remembers.
 */
async function confirm(context: JobContext, wayIn: WayIn, prove: () => Promise<void>): Promise<LockdownState> {
  const { log } = context;
  const state = await readUndoState(context, wayIn);
  if (!state.isArmed && !state.lockdown.isLockedDown) {
    throw new StepFailure('The machine has undone the change before Fleet confirmed it');
  }
  if (state.isArmed) log(`The undo is armed. Without the confirmation of Fleet it runs ${describeWait(state)}`);
  await prove();
  if (!state.isArmed) {
    log(`Nothing had to change. Public SSH is closed since ${state.lockdown.since}`);
    return state.lockdown;
  }
  const { code, problems } = await readFromMachine(context, wayIn, confirmCommand);
  if (code !== 0) throw new StepFailure(`The machine did not accept the confirmation: ${problems}`);
  const { lockdown, isArmed } = await readUndoState(context, wayIn);
  if (isArmed || !lockdown.isLockedDown) throw new StepFailure('The machine does not remember the confirmation');
  log(`Confirmed. The undo is cancelled, and the machine remembers since ${lockdown.since} that it is locked down`);
  return lockdown;
}

interface UndoOutcome {
  /** Set when the confirmation had arrived and only its answer was lost. */
  confirmed: LockdownState | null;
  sentence: string;
}

/** Watches the machine go back, because the owner must know whether there is a way in. Confirms nothing. */
async function followUndo(context: JobContext, wayIn: WayIn, before: UndoState): Promise<UndoOutcome> {
  const { database, log } = context;
  const { machineId } = wayIn.access;
  log('That failed, so Fleet confirms nothing. It looks for what the machine does now');
  const first = await readUndoStateFromAnywhere(context, wayIn);
  if (first?.isArmed) log(`The undo runs ${describeWait(first)}. Fleet waits for it`);
  if (!first)
    log(
      `The machine does not answer. Its undo runs by itself, at the latest ${longestUndoMinutes} minutes after its last start`,
    );
  const state = first && !first.isArmed ? first : await waitUntilSettled(context, wayIn);
  if (!state) {
    return {
      confirmed: null,
      sentence:
        'Fleet could not see whether the machine has undone the change. If you cannot log in either, open the console of ' +
        'the provider and run: sudo fleet-restore-ssh',
    };
  }
  const { lockdown, lastUndoAt } = state;
  saveLockdownState(database, machineId, lockdown);
  if (lockdown.isLockedDown && lockdown.since !== before.lockdown.since) return { confirmed: lockdown, sentence: '' };
  if (lastUndoAt === before.lastUndoAt) return { confirmed: null, sentence: 'The machine is as it was before' };
  const answers = await askPorts(context, listPublicPorts(context));
  const open = answers.filter(({ answer }) => answer === 'open').map(describePort);
  log(
    `The machine put its firewall and SSH settings back at ${lastUndoAt}. Answers again: ${open.join(', ') || 'nothing'}`,
  );
  return {
    confirmed: null,
    sentence: `The machine put its firewall and SSH settings back at ${lastUndoAt}, so you can log in as before`,
  };
}

interface PublicPort {
  host: string;
  port: number;
}
type AskedPort = PublicPort & { answer: PortAnswer };

/** What a stranger would try. Nothing at home, where the public address belongs to the router. */
function listPublicPorts(context: JobContext): PublicPort[] {
  const { id, hosting } = readTarget(context);
  if (hosting === 'home') return [];
  return context.database
    .select({ host: machineAddress.address })
    .from(machineAddress)
    .where(
      and(eq(machineAddress.machineId, id), eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active')),
    )
    .all()
    .flatMap(({ host }) => [defaultSshPort, fleetSshPort].map((port) => ({ host, port })));
}

const askPorts = ({ signal }: JobContext, ports: PublicPort[]): Promise<AskedPort[]> =>
  Promise.all(ports.map(async ({ host, port }) => ({ host, port, answer: await probePort(host, port, signal) })));

const describePort = ({ host, port }: PublicPort) => `port ${port} of ${host}`;

/** A refused connection has passed the firewall, so only silence counts as closed. */
async function expectSilence(context: JobContext, ports: PublicPort[], before: AskedPort[]) {
  const { log } = context;
  const asked = await askPorts(context, ports);
  const answering = asked.filter(({ answer }) => answer === 'open' || answer === 'refused');
  if (answering.length > 0) {
    throw new StepFailure(`The internet still reaches ${answering.map(describePort).join(' and ')}`);
  }
  for (const { answer, ...port } of asked) {
    const couldAnswer = before.some(
      (earlier) => earlier.host === port.host && earlier.port === port.port && earlier.answer === 'open',
    );
    if (answer === 'no_route') {
      log(`Fleet's machine has no way to ask ${describePort(port)}. The machine itself has tested that it is closed`);
    } else log(`From the internet, ${describePort(port)} does not answer${couldAnswer ? ' any more' : ', as before'}`);
  }
}

function saveClosed({ database }: JobContext, machineId: string, lockdown: LockdownState, before: LockdownState) {
  database.transaction((transaction) => {
    saveLockdownState(transaction, machineId, lockdown);
    listAccess(transaction, machineId)
      .filter(({ host }) => describeAddress(host).scope !== 'tailnet')
      .forEach(({ id }) => markUnreachable(transaction, id));
    if (lockdown.since === before.since) return;
    const message = 'SSH is closed to the internet';
    recordEvent(transaction, { machineId, type: 'public_ssh_closed', message, actor: 'fleet' });
  });
}

const endSentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

function describeWait({ secondsLeft }: UndoState): string {
  if (secondsLeft === null) return 'soon';
  const seconds = Math.max(0, Math.round(secondsLeft));
  const at = new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  return `in ${Math.floor(seconds / secondsPerMinute)} min ${seconds % secondsPerMinute} s, at ${at}`;
}

const cutOffText =
  'Fleet stopped in the middle. Unless the lines above say "Confirmed", nothing was confirmed: a machine that had begun to ' +
  `close SSH opens it again by itself, at the latest ${longestUndoMinutes} minutes after its last change or restart. ` +
  'Run the job again to close it. Fleet then waits for the undo first\n';

/** Tells the owner what a machine does whose lockdown lost its worker or was cancelled. For the end of a job. */
export function explainCutOffLockdown(transaction: Transaction, jobId: string) {
  transaction
    .update(jobStep)
    .set({ output: sql`${jobStep.output} || ${cutOffText}` })
    .where(
      and(
        eq(jobStep.jobId, jobId),
        eq(jobStep.key, 'lockdown'),
        eq(jobStep.status, 'failed'),
        inArray(jobStep.error, [interruptedNote, cancelledNote]),
      ),
    )
    .run();
}
