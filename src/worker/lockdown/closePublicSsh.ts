import { setTimeout as wait } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { isDiskFull } from '../../server/disk';
import { describeError } from '../../server/log';
import { describeAddress } from '../../server/machines/addressScope';
import { listAccess, markUnreachable, type Access } from '../../server/ssh/access';
import { forgetLockdownState, saveLockdownState, type LockdownState } from '../../server/ssh/lockdownState';
import { findHomeNetworkProblem, findLockdownProblem, findTailnetAccess } from '../../server/ssh/publicSsh';
import { defaultSshPort, fleetSshPort, jobDiskFullProblem } from '../../shared';
import { runPlaybook } from '../ansible';
import { StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { detectMachine } from '../setUpMachine/detectMachine';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { proveTailnetLogin } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';
import { saveFinding } from '../saveFinding';
import { probePort, writeSshFiles, type PortAnswer } from '../ssh';
import { explainCutOff } from './explainCutOff';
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
const noTailnetLogin = 'Fleet has no login over Tailscale on this machine';

/** The step of a setup. `findStepSkip` leaves it out where public SSH has to stay. */
export const lockDownNewMachine: Step = async (context) => {
  const { database, job, settings } = context;
  const access = findTailnetAccess(database, job.machineId ?? '', settings.FLEET_ADMIN_USER);
  if (!access) throw new StepFailure(noTailnetLogin);
  // A machine that was active before may have work on it, and only the owner can allow a restart then.
  const mayRestart = readTarget(context).lifecycle === 'bootstrapping';
  await closePublicSsh(context, access, { mayRestart, homeNetwork: null });
  return succeeded;
};

/** The job of its own, for a machine that is set up already. */
export const lockDownMachine: Step = async (context) => {
  const { database, job, settings } = context;
  const machineId = job.machineId ?? '';
  const problem = findLockdownProblem(database, machineId, settings);
  const access = findTailnetAccess(database, machineId, settings.FLEET_ADMIN_USER);
  if (problem || !access) throw new StepFailure(problem ?? noTailnetLogin);
  const { mayRestart = false, homeNetwork = null } = jobParametersSchema.parse(job.parameters);
  if (readTarget(context).hosting === 'home') {
    context.log('Looking at the machine for its home network, because it can have moved since the last time');
    const wayIn = { access, files: writeSshFiles(context, access), sudoPassword: null };
    const { areAddressesRead } = await detectMachine(context, wayIn);
    if (!areAddressesRead) {
      throw new StepFailure(
        'Fleet could not read the addresses of the machine, so it cannot tell its home network. Nothing was changed',
      );
    }
  }
  const networkProblem = findHomeNetworkProblem(database, machineId, homeNetwork);
  if (networkProblem) throw new StepFailure(`${networkProblem}. Nothing was changed`);
  if (homeNetwork) context.log(`SSH stays open from the home network ${homeNetwork}, on port ${fleetSshPort}`);
  await closePublicSsh(context, access, { mayRestart, homeNetwork });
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
async function closePublicSsh(
  context: JobContext,
  access: Access,
  { mayRestart, homeNetwork }: { mayRestart: boolean; homeNetwork: string | null },
) {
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
  // Until the machine has answered again, Fleet does not know. With a full disk this fails, and nothing was changed yet. To
  // wait for space here would make the proofs above old.
  if (!before.lockdown.isLockedDown) forgetLockdownState(database, machineId);

  let lockdown: LockdownState;
  let hasSentConfirmation = false;
  try {
    const variables = {
      ...readVariables(context, access),
      // The one that was checked, because the primary address can have changed while Fleet waited for an earlier undo.
      ...(homeNetwork && { fleet_home_network: homeNetwork }),
      fleet_lockdown_reboot: mayRestart,
      fleet_rollback_minutes: undoMinutes,
    };
    await runPlaybook(context, { ...wayIn, tags: ['lockdown'], variables, isLoginProvenNext: true });
    log('Now the login that decides, over a new connection');
    await proveTailnetLogin(context, wayIn, host);
    const state = await readUndoState(context, wayIn);
    if ((!state.isArmed && !state.lockdown.isLockedDown) || state.lastUndoAt !== before.lastUndoAt) {
      throw new StepFailure('The undo was no longer armed before Fleet confirmed the change');
    }
    if (state.isArmed) log(`The undo is armed. Without the confirmation of Fleet it runs ${describeWait(state)}`);
    await expectSilence(context, publicPorts, answersBefore);
    if (state.isArmed) {
      log('Sending the confirmation');
      hasSentConfirmation = true;
      lockdown = await confirm(context, wayIn, before);
    } else {
      log(`Nothing had to change. Public SSH is closed since ${state.lockdown.since}`);
      lockdown = state.lockdown;
    }
  } catch (error) {
    if (context.signal.aborted) throw error;
    const outcome = await followUndo(context, wayIn, before, answersBefore);
    if (!outcome.confirmed || !hasSentConfirmation) {
      throw new StepFailure(
        `${endSentence(isDiskFull(error) ? jobDiskFullProblem : describeError(error))} ${outcome.sentence}`,
      );
    }
    log('The confirmation had reached the machine after all');
    lockdown = outcome.confirmed;
  }
  await saveClosed(context, machineId, lockdown, before.lockdown);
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
  if (!settled || settled.isArmed) {
    throw new StepFailure(
      'An earlier change of the firewall or SSH is still waiting for its undo. "sudo fleet-rollback status" on the machine shows why',
    );
  }
  log(`The earlier change is undone${settled.lastUndoAt ? ` since ${settled.lastUndoAt}` : ''}`);
  return settled;
}

/** Waits for the longest time that an undo can take. Gives the last answer, or null when no login works. */
async function waitUntilSettled(context: JobContext, wayIn: WayIn): Promise<UndoState | null> {
  const until = Date.now() + watchMilliseconds;
  for (;;) {
    const state = await readUndoStateFromAnywhere(context, wayIn);
    if ((state && !state.isArmed) || Date.now() + lookAgainMilliseconds > until) return state;
    await wait(lookAgainMilliseconds, undefined, { signal: context.signal });
  }
}

function explainPlan({ log }: JobContext, mayRestart: boolean) {
  log(
    'Before it changes anything, the machine saves its firewall and SSH settings and starts a timer that puts them back. ' +
      `The timer waits ${longestUndoMinutes} minutes while the changes are made and then ${undoMinutes} minutes for the ` +
      'login of Fleet. Fleet cancels it only after that login. If Fleet stops or cannot log in, public SSH opens again by itself',
  );
  log(
    mayRestart
      ? 'The machine restarts once with the timer armed, to show that Tailscale comes back by itself'
      : 'The machine is not restarted, so nothing shows whether Tailscale comes back by itself after a restart',
  );
}

/** Cancels the undo. Only for after every proof. Gives what the machine remembers. */
async function confirm(context: JobContext, wayIn: WayIn, before: UndoState): Promise<LockdownState> {
  const { code, problems } = await readFromMachine(context, wayIn, confirmCommand);
  if (code !== 0) throw new StepFailure(`The machine did not accept the confirmation: ${problems}`);
  const { lockdown, isArmed, lastUndoAt } = await readUndoState(context, wayIn);
  if (isArmed || !lockdown.isLockedDown) throw new StepFailure('The machine does not remember the confirmation');
  if (lastUndoAt !== before.lastUndoAt) throw new StepFailure('The undo ran while Fleet confirmed the change');
  context.log(
    `Confirmed. The undo is cancelled, and the machine remembers since ${lockdown.since} that it is locked down`,
  );
  return lockdown;
}

interface UndoOutcome {
  /** Set when the confirmation had arrived and only its answer was lost. */
  confirmed: LockdownState | null;
  sentence: string;
}

/** Watches the machine go back, because the owner must know whether there is a way in. Confirms nothing. */
async function followUndo(
  context: JobContext,
  wayIn: WayIn,
  before: UndoState,
  answersBefore: AskedPort[],
): Promise<UndoOutcome> {
  const { log } = context;
  const { machineId } = wayIn.access;
  log('That failed, so Fleet confirms nothing. It looks for what the machine does now');
  const first = await readUndoStateFromAnywhere(context, wayIn);
  if (first?.isArmed) log(`The undo runs ${describeWait(first)}. Fleet waits for it`);
  if (!first)
    log(
      `The machine does not answer. Its undo runs by itself, at the latest ${longestUndoMinutes} minutes after its last start`,
    );
  const state = first && !first.isArmed ? first : await waitUntilSettled(context, wayIn);
  if (!state || state.isArmed) {
    const isIncomplete = state?.hasUndoFailed && state.lastUndoAt !== before.lastUndoAt;
    return {
      confirmed: null,
      sentence: isIncomplete
        ? `The undo ran at ${state.lastUndoAt} but could not put everything back. Run on the machine: sudo fleet-restore-ssh`
        : 'Fleet could not see whether the machine has undone the change. If you cannot log in either, open the console of ' +
          'the provider and run: sudo fleet-restore-ssh',
    };
  }
  const { lockdown, lastUndoAt } = state;
  const answers = await askPorts(context, listPublicPorts(context));
  const open = answers.filter(({ answer }) => answer === 'open').map(describePort);
  if (lockdown.isLockedDown) {
    // The page must not call a machine closed that a stranger reaches.
    if (answers.some(isReachable)) {
      await saveFinding(context, (transaction) => forgetLockdownState(transaction, machineId));
      return {
        confirmed: null,
        sentence:
          'The machine remembers that it is locked down, but a rule that Fleet did not find lets the internet in. ' +
          '"sudo ufw status" and /etc/ufw/before.rules on the machine can show it',
      };
    }
    await saveFinding(context, (transaction) => saveLockdownState(transaction, machineId, lockdown));
    if (lockdown.since === before.lockdown.since) {
      return { confirmed: null, sentence: 'Public SSH was closed before and still is' };
    }
    const sentence = `Public SSH is closed all the same: the machine was told at ${lockdown.since} to keep it so`;
    return { confirmed: lastUndoAt === before.lastUndoAt ? lockdown : null, sentence };
  }
  if (lastUndoAt === before.lastUndoAt) {
    const openBefore = answersBefore.filter(({ answer }) => answer === 'open').map(describePort);
    if (openBefore.length > 0 && openBefore.every((port) => open.includes(port))) {
      await saveFinding(context, (transaction) => saveLockdownState(transaction, machineId, lockdown));
      return { confirmed: null, sentence: 'The machine is as it was before' };
    }
    // Such as after `fleet-rollback confirm` by hand, which keeps the change without the mark.
    await saveFinding(context, (transaction) => forgetLockdownState(transaction, machineId));
    return {
      confirmed: null,
      sentence:
        'No undo is armed and none has run, so what was changed stays. If SSH does not answer where it should, run this ' +
        'job again, or on the machine: sudo fleet-restore-ssh',
    };
  }
  await saveFinding(context, (transaction) => saveLockdownState(transaction, machineId, lockdown));
  const undone = `The machine put its firewall and SSH settings back at ${lastUndoAt}`;
  log(`${undone}. ${open.length > 0 ? `Answers again: ${open.join(', ')}` : 'Fleet saw no public port answer'}`);
  return { confirmed: null, sentence: open.length > 0 ? `${undone}, so you can log in as before` : undone };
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
const isReachable = ({ answer }: AskedPort) => answer === 'open' || answer === 'refused';

async function expectSilence(context: JobContext, ports: PublicPort[], before: AskedPort[]) {
  const { log } = context;
  if (ports.length === 0) {
    log('Fleet did not look from outside: at home the address is that of the router, and else it knows no public one');
  }
  const asked = await askPorts(context, ports);
  const answering = asked.filter(isReachable);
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

function saveClosed(context: JobContext, machineId: string, lockdown: LockdownState, before: LockdownState) {
  return saveFinding(context, (transaction) => {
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

/** Leaves open which of both it is: the output of an earlier try is above it, and the last lines can be lost. */
const cutOffText =
  'Fleet stopped in the middle, so it does not know how this ended. Either the login over Tailscale worked and public SSH is ' +
  'closed for good, or nothing was confirmed: then a machine that had begun to close SSH opens it again by itself, at the ' +
  `latest ${longestUndoMinutes} minutes after its last change or restart. Run the job again to finish. Fleet then waits for ` +
  'the undo first\n';

export const explainCutOffLockdown = (transaction: Transaction, jobId: string) =>
  explainCutOff(transaction, { jobId, key: 'lockdown', text: cutOffText });
