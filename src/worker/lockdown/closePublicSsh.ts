import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { applyDetection } from '../../server/detection/applyDetection';
import { recordEvent } from '../../server/events/events';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { isDiskFull } from '../../server/disk';
import { describeError } from '../../server/log';
import { describeAddress } from '../../server/machines/addressScope';
import { listAccess, markUnreachable, type Access } from '../../server/ssh/access';
import {
  describePort,
  describeRefusals,
  explainOpenings,
  findOpenings,
  hiddenRuleAdvice,
  listPublicAddresses,
  publicSshClosed,
  readLastAnswers,
  saveAnswers,
  judgeSilence,
  saveLockdownState,
  noLook,
  saveUnfinishedCheck,
  type Found,
  type LockdownState,
  type NewLockdownState,
  type PublicPort,
  type PublicTcpPort,
} from '../../server/ssh/lockdownState';
import { saveClosing, takeBackClosing } from '../../server/ssh/publicSshHistory';
import { findHomeNetworkProblem, findLockdownProblem, findTailnetAccess } from '../../server/ssh/publicSsh';
import {
  addressFamilyLabels,
  defaultSshPort,
  fleetSshPort,
  jobDiskFullProblem,
  type AddressFamily,
} from '../../shared';
import { runPlaybook } from '../ansible';
import { StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { detectMachine, runAudit } from '../setUpMachine/detectMachine';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { proveTailnetLogin } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';
import { saveFinding } from '../saveFinding';
import { hasAnswered, probePort, writeSshFiles, type PortAnswer } from '../ssh';
import { explainCutOff } from './explainCutOff';
import { findSshBehind } from './lookFromOutside';
import {
  askFromAnywhere,
  describeEvidence,
  readSshEvidence,
  readUndoState,
  type LockdownMark,
  type UndoState,
} from './undoState';

const confirmCommand = 'sudo -n /usr/local/sbin/fleet-rollback confirm lockdown';
/** The least that the role `lockdown` accepts. It has to cover Tailscale's start and one login. */
const undoMinutes = 5;
/** `lockdown_apply_minutes` of the role: how long the undo waits while the changes are made. */
const longestUndoMinutes = 15;
/** The role begins the wait again after its restart of the machine. */
const watchMilliseconds = (longestUndoMinutes + undoMinutes) * 60_000;
const lookAgainMilliseconds = 15_000;
const secondsPerMinute = 60;
const mostTries = 3;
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
  saveUnfinishedCheck(database, machineId, stoppedCheck);
  context.log("Reading the machine's addresses, because they may have changed since the last time");
  const wayIn = { access, files: writeSshFiles(context, access), sudoPassword: null };
  const { areAddressesRead } = await detectMachine(context, wayIn);
  // What the machine has just said about its lockdown replaced the row, and the check has not begun yet.
  saveUnfinishedCheck(database, machineId, stoppedCheck);
  if (!areAddressesRead && readTarget(context).hosting === 'home') {
    throw new StepFailure(
      'Fleet could not read the addresses of the machine, so it cannot determine its home network. Nothing was changed',
    );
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

/** While a job works, and after one that was cancelled or cut off. */
const stoppedCheck = 'If no job is running, its page says why.';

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
  // Until the machine has answered to all of this, Fleet does not know, also when it was closed before.
  saveUnfinishedCheck(database, machineId, stoppedCheck);
  const wayIn: WayIn = { access, files: writeSshFiles(context, access), sudoPassword: null };
  const before = await waitForEarlierUndo(context, wayIn);
  log('Two separate new logins over Tailscale have to work before anything is changed');
  await proveTailnetLogin(context, wayIn, host);
  await proveTailnetLogin(context, wayIn, host);
  const answersBefore = await askPortsAgain(context, listPublicPorts(context));
  const notAnswered = answersBefore.filter(({ answer }) => !hasAnswered(answer));
  saveAnswers(database, machineId, {
    answered: answersBefore.filter(({ answer }) => hasAnswered(answer)),
    // On a machine that is locked down already, no answer is what has to be. On another one, Fleet cannot see that port.
    lost: before.lockdown.isLockedDown ? [] : notAnswered,
  });
  explainPlan(context, mayRestart);
  // With a full disk this fails, and nothing was changed yet. To wait for space here would make the proofs above old.
  saveClosing(database, machineId);
  saveUnfinishedCheck(database, machineId, stoppedCheck, { ...noLook, mayHaveChanged: true });

  let lockdown: LockdownMark;
  let silence: Silence = { closedAddresses: [], unprovenAddresses: [] };
  let found = nothingFound;
  let hasSentConfirmation = false;
  try {
    const variables = {
      // The network that was checked, because the primary address can have changed while Fleet waited for an earlier undo.
      ...readVariables(context, access, homeNetwork),
      fleet_lockdown_reboot: mayRestart,
      fleet_rollback_minutes: undoMinutes,
    };
    await runPlaybook(context, { ...wayIn, tags: ['lockdown'], variables, isLoginProvenNext: true });
    log('Now the deciding login, over a new connection');
    await proveTailnetLogin(context, wayIn, host);
    const state = await readUndoState(context, wayIn);
    if ((!state.isArmed && !state.lockdown.isLockedDown) || state.lastUndoAt !== before.lastUndoAt) {
      throw new StepFailure('The undo was no longer armed before Fleet confirmed the change');
    }
    if (state.isArmed) log(`The undo is armed. Without Fleet's confirmation, it runs ${describeWait(state)}`);
    found = await expectNoOpening(context, wayIn);
    // Again, because the machine has just said which addresses it has.
    silence = await expectSilence(context, listPublicPorts(context), answersBefore);
    await expectNoSshBehind(context, found.publicPorts);
    if (state.isArmed) {
      log('Sending the confirmation');
      hasSentConfirmation = true;
      lockdown = await confirm(context, wayIn, before);
    } else {
      log(`Nothing had to change. Public SSH has been closed since ${state.lockdown.since}`);
      lockdown = state.lockdown;
    }
  } catch (error) {
    if (context.signal.aborted) throw error;
    const failure = endSentence(isDiskFull(error) ? jobDiskFullProblem : describeError(error));
    const outcome = await followUndo(context, wayIn, { before, answersBefore, failure });
    if (!outcome.confirmed || !hasSentConfirmation) {
      throw new StepFailure(`${failure} ${outcome.sentence}`);
    }
    log('The confirmation reached the machine after all');
    lockdown = outcome.confirmed;
  }
  await saveClosed(context, { ...lockdown, ...found, ...silence }, before.lockdown);
}

/** An undo that waits belongs to a change that was cut off. It has to run first, because two changes cannot share one. */
export async function waitForEarlierUndo(context: JobContext, wayIn: WayIn): Promise<UndoState> {
  const { log } = context;
  const state = await readUndoState(context, wayIn);
  if (!state.isArmed) return state;
  log(
    'An earlier change to the firewall or SSH on this machine was never confirmed, such as a lockdown that was interrupted. ' +
      `The machine undoes it ${describeWait(state)}. Fleet waits for that and then starts again`,
  );
  const settled = await waitUntilSettled(context, wayIn, readUndoState);
  if (!settled || settled.isArmed) {
    throw new StepFailure(
      'An earlier change to the firewall or SSH is still waiting to be undone. "sudo fleet-rollback status" on the machine shows why',
    );
  }
  log(`The earlier change was undone${settled.lastUndoAt ? ` at ${settled.lastUndoAt}` : ''}`);
  return settled;
}

/** Waits for the longest time that an undo can take. Gives the last answer, or null when no login worked. */
export async function waitUntilSettled<State extends { isArmed: boolean }>(
  context: JobContext,
  wayIn: WayIn,
  read: (context: JobContext, wayIn: WayIn) => Promise<State>,
): Promise<State | null> {
  const until = Date.now() + watchMilliseconds;
  let state: State | null = null;
  for (;;) {
    state = (await askFromAnywhere(context, wayIn, read)) ?? state;
    if ((state && !state.isArmed) || Date.now() + lookAgainMilliseconds > until) return state;
    await wait(lookAgainMilliseconds, undefined, { signal: context.signal });
  }
}

function explainPlan({ log }: JobContext, mayRestart: boolean) {
  log(
    'Before it changes anything, the machine saves its firewall and SSH settings and starts a timer that restores them. ' +
      `The timer waits ${longestUndoMinutes} minutes while the changes are made, and then ${undoMinutes} minutes for ` +
      "Fleet's login. Fleet cancels it only after that login. If Fleet stops or cannot log in, public SSH opens again by itself",
  );
  log(
    mayRestart
      ? 'The machine restarts once with the timer armed, to show that Tailscale comes back by itself'
      : 'The machine is not restarted, so nothing shows whether Tailscale comes back by itself after a restart',
  );
}

/** Cancels the undo. Only for after every proof. Gives what the machine remembers. */
async function confirm(context: JobContext, wayIn: WayIn, before: UndoState): Promise<LockdownMark> {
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
  confirmed: LockdownMark | null;
  sentence: string;
}

/** Watches the machine go back, because the owner must know whether there is a way in. Confirms nothing. */
async function followUndo(
  context: JobContext,
  wayIn: WayIn,
  { before, answersBefore, failure }: { before: UndoState; answersBefore: AskedPort[]; failure: string },
): Promise<UndoOutcome> {
  const { log } = context;
  const { machineId } = wayIn.access;
  log('That failed, so Fleet confirms nothing. It is checking what the machine is doing now');
  const first = await askFromAnywhere(context, wayIn, readUndoState);
  if (first?.isArmed) log(`The undo runs ${describeWait(first)}. Fleet waits for it`);
  if (!first)
    log(
      `The machine does not respond. Its undo runs by itself, at the latest ${longestUndoMinutes} minutes after its last change or restart`,
    );
  const state = first && !first.isArmed ? first : await waitUntilSettled(context, wayIn, readUndoState);
  if (!state || state.isArmed) {
    // Whatever answers on a port of SSH can be seen without a login.
    const reachable = (await askPorts(context, listPublicPorts(context))).filter(({ answer }) => answer === 'open');
    const openPorts = [...new Set(reachable.map(({ port }) => port))];
    const look = { openPorts, hasLoggedIn: false };
    await saveFinding(context, (transaction) => saveUnfinishedCheck(transaction, machineId, failure, look));
    const reach = reachable.length > 0 ? `the internet can reach ${reachable.map(describePort).join(' and ')}. ` : '';
    const isIncomplete = state?.hasUndoFailed && state.lastUndoAt !== before.lastUndoAt;
    return {
      confirmed: null,
      sentence: isIncomplete
        ? `The undo ran at ${state.lastUndoAt} but could not restore everything. ` +
          `${state.isSshDown ? 'SSH does not respond there either, and the machine' : 'The machine has opened SSH in the meantime and'} ` +
          'tries again by itself. If its disk is full, free up some space'
        : state
          ? `When Fleet last logged in, at ${state.readAt}, the undo on the machine was still armed, so nothing was undone by then. ` +
            `${reach && 'From outside, '}${reach}To open SSH now, run on the machine or at the provider's console: sudo fleet-restore-ssh`
          : `Fleet could not see whether the machine has undone the change. ${reach && 'It could not log in, but '}${reach}` +
            "If you cannot log in either, open the provider's console and run: sudo fleet-restore-ssh",
    };
  }
  const { lockdown, lastUndoAt } = state;
  const evidence = lockdown.isLockedDown ? await askFromAnywhere(context, wayIn, readSshEvidence) : null;
  const answers = await askPorts(context, listPublicPorts(context, evidence?.sshPorts ?? []));
  const addresses = listPublicAddresses(context.database, readTarget(context));
  for (const port of await findSshBehind(addresses, evidence?.publicPorts ?? [], context.signal)) {
    const isKnown = answers.some(({ host, port: number }) => host === port.host && number === port.port);
    if (!isKnown) answers.push({ ...port, answer: 'open' });
  }
  const openAnswers = answers.filter(({ answer }) => answer === 'open');
  const open = openAnswers.map(describePort);
  const look = { openPorts: [...new Set(openAnswers.map(({ port }) => port))], hasLoggedIn: true };
  const openedInstead =
    state.hasUndoFailed && lastUndoAt !== before.lastUndoAt
      ? `The settings that the machine had saved are damaged, so at ${lastUndoAt} it opened SSH instead of restoring them`
      : null;
  if (lockdown.isLockedDown) {
    const { seen, problem } = judgeLockedMachine(
      lockdown,
      evidence && findOpenings(evidence, readTarget(context).hosting),
      answers,
      judgeSilence(context.database, machineId, answers),
    );
    await saveFinding(context, (transaction) => {
      if (seen) saveLockdownState(transaction, machineId, { ...seen, failure });
      else saveUnfinishedCheck(transaction, machineId, failure, look);
    });
    if (problem) return { confirmed: null, sentence: openedInstead ? `${openedInstead}. ${problem}` : problem };
    if (state.sshAfterUndo === 'open' && lastUndoAt !== before.lastUndoAt) {
      return {
        confirmed: null,
        sentence: `The undo ran at ${lastUndoAt}, and SSH is open to the internet. The public SSH finding names the rule. Remove that rule, then run this again`,
      };
    }
    if (lockdown.since === before.lockdown.since) {
      return {
        confirmed: null,
        sentence:
          'The machine was locked down before and remembers that, but this check did not finish, so Fleet does not know whether SSH is closed',
      };
    }
    const sentence = `The machine is locked down nevertheless: Fleet's confirmation reached it at ${lockdown.since}`;
    return { confirmed: lastUndoAt === before.lastUndoAt ? lockdown : null, sentence };
  }
  if (lastUndoAt === before.lastUndoAt) {
    const openBefore = answersBefore.filter(({ answer }) => answer === 'open').map(describePort);
    if (openBefore.length > 0 && openBefore.every((port) => open.includes(port))) {
      await saveFinding(context, (transaction) => saveLockdownState(transaction, machineId, lockdown));
      return { confirmed: null, sentence: 'The machine is in the same state as before' };
    }
    // Such as after `fleet-rollback confirm` by hand, which keeps the change without the mark.
    await saveFinding(context, (transaction) => saveUnfinishedCheck(transaction, machineId, failure, look));
    return {
      confirmed: null,
      sentence:
        'No undo is armed and none has run, so what was changed stays. If SSH does not respond where it should, run this ' +
        'job again, or on the machine: sudo fleet-restore-ssh',
    };
  }
  await saveFinding(context, (transaction) => {
    saveLockdownState(transaction, machineId, lockdown);
    if (!openedInstead && !state.sshAfterUndo) takeBackClosing(transaction, machineId);
  });
  const undone = openedInstead ?? `The machine restored its firewall and SSH settings at ${lastUndoAt}`;
  log(
    `${undone}. ${open.length > 0 ? `Responding again: ${open.join(', ')}` : 'Fleet got no response from a public port'}`,
  );
  return { confirmed: null, sentence: open.length > 0 ? `${undone}, so you can log in as before` : undone };
}

const nothingFound: Found = {
  unexpectedPorts: [],
  openings: [],
  portsAfterRestart: [],
  isRestartChecked: false,
  publicPorts: [],
};

/**
 * What Fleet may say about a machine that remembers its lockdown, after something failed. That is never "closed", because
 * the job did not get to its end. `seen` is null when Fleet knows nothing.
 */
function judgeLockedMachine(
  lockdown: LockdownMark,
  found: Found | null,
  answers: AskedPort[],
  silence: Silence,
): { seen: NewLockdownState | null; problem: string | null } {
  const openPorts = [...new Set(answers.filter(({ answer }) => answer === 'open').map(({ port }) => port))];
  const openings = found ?? nothingFound;
  const seen = {
    ...lockdown,
    ...silence,
    openPorts,
    ...openings,
  };
  const remembers = 'The machine remembers that it is locked down, but';
  const reason = explainOpenings(openings);
  const open = answers.filter(({ answer }) => answer === 'open');
  if (open.length > 0) {
    const problem = `${remembers} the internet can reach ${open.map(describePort).join(' and ')}. ${reason ?? hiddenRuleAdvice}`;
    return { seen, problem };
  }
  const refused = answers.filter(({ answer }) => answer === 'refused');
  if (refused.length > 0) {
    const problem = `${remembers} Fleet does not know whether it is closed. ${describeRefusals(refused)}${reason ? ` ${reason}` : ''}`;
    return { seen: reason ? seen : null, problem };
  }
  if (!found) {
    const problem = `${remembers} it did not report which ports SSH listens on and which rules let it in, so Fleet does not know whether it is closed`;
    return { seen: null, problem };
  }
  return { seen, problem: reason && `${remembers} that is not enough. ${reason}` };
}

/** The role has looked at this too. Here the answer is as new as the look from outside. */
async function expectNoOpening(context: JobContext, wayIn: WayIn): Promise<Found> {
  const { database, job } = context;
  const machineId = job.machineId ?? '';
  const audit = await runAudit(context, wayIn);
  const result = applyDetection(database, { machineId, audit });
  if (!result.ok) throw new StepFailure(result.problem);
  // That was the machine alone. The look from outside is still missing.
  saveUnfinishedCheck(database, machineId, stoppedCheck, { ...noLook, mayHaveChanged: true });
  if (!result.areAddressesRead) {
    throw new StepFailure('The machine does not report which addresses it has, so Fleet cannot check all of them');
  }
  if (result.foreignAddresses.length > 0) {
    throw new StepFailure(
      `${result.foreignAddresses.join('. ')}. Fleet can only check the addresses listed for this machine. ` +
        'Remove the address from the other machine, then close public SSH again',
    );
  }
  const found = findOpenings(describeEvidence(audit), readTarget(context).hosting);
  if (!found) throw new StepFailure('The machine does not report which ports SSH listens on and which rules let it in');
  const reason = explainOpenings(found);
  if (reason) throw new StepFailure(reason);
  context.log(
    'On the machine itself, SSH listens on no other port and none is set up for the next restart, and no rule of the firewall, loaded or saved, lets in connections from the internet',
  );
  return found;
}

/** A rule for another service can lead to an SSH server that nothing on the machine shows as one, such as under another name. */
async function expectNoSshBehind(context: JobContext, publicPorts: PublicTcpPort[]) {
  const { log, signal } = context;
  const list = (isFleet: boolean) =>
    publicPorts
      .filter((port) => port.isFleet === isFleet)
      .map(({ port }) => port)
      .join(', ') || 'none';
  log(`TCP ports that UFW opens to everyone, by Fleet's rules: ${list(true)}. By other rules: ${list(false)}`);
  const answering = await findSshBehind(
    listPublicAddresses(context.database, readTarget(context)),
    publicPorts,
    signal,
  );
  if (answering.length > 0) {
    throw new StepFailure(
      `The internet can reach an SSH server on ${answering.map(describePort).join(' and ')}. Turn it off on the machine, or remove the rule for it with "sudo ufw delete"`,
    );
  }
}

type FamilyPort = PublicPort & { family: AddressFamily };
type AskedPort = FamilyPort & { answer: PortAnswer };
type Silence = Pick<LockdownState, 'closedAddresses' | 'unprovenAddresses'>;

/** What a stranger would try. */
const listPublicPorts = (context: JobContext, sshPorts: number[] = []): FamilyPort[] =>
  listPublicAddresses(context.database, readTarget(context)).flatMap(({ address: host, family }) =>
    [...new Set([defaultSshPort, fleetSshPort, ...sshPorts])].map((port) => ({ host, family, port })),
  );

const askPorts = ({ signal }: JobContext, ports: FamilyPort[]): Promise<AskedPort[]> =>
  Promise.all(ports.map(async (port) => ({ ...port, answer: await probePort(port.host, port.port, signal) })));

/** One lost packet must not count as a port that Fleet cannot see. */
async function askPortsAgain(context: JobContext, ports: FamilyPort[]): Promise<AskedPort[]> {
  let asked = await askPorts(context, ports);
  for (let tries = 1; tries < mostTries && asked.some(({ answer }) => answer === 'silent'); tries += 1) {
    asked = await Promise.all(
      asked.map(async (port) =>
        port.answer === 'silent' ? { ...port, answer: await probePort(port.host, port.port, context.signal) } : port,
      ),
    );
  }
  return asked;
}

/** A refused connection can have passed the firewall, so only silence counts as closed. */
async function expectSilence(context: JobContext, ports: FamilyPort[], before: AskedPort[]): Promise<Silence> {
  const { database, job, log } = context;
  const readLastAnswer = readLastAnswers(database, job.machineId ?? '');
  if (ports.length === 0) {
    log(
      'Fleet did not check from outside: at home, the public IPv4 address belongs to the router, and Fleet knows no other one',
    );
  }
  const asked = await askPorts(context, ports);
  const open = asked.filter(({ answer }) => answer === 'open');
  if (open.length > 0) throw new StepFailure(`The internet can still reach ${open.map(describePort).join(' and ')}`);
  const refused = asked.filter(({ answer }) => answer === 'refused');
  if (refused.length > 0) throw new StepFailure(describeRefusals(refused));
  for (const { answer, ...port } of asked) {
    const hasAnsweredBefore = before.some(
      (earlier) => earlier.host === port.host && earlier.port === port.port && hasAnswered(earlier.answer),
    );
    const lastAnswer = readLastAnswer(port);
    if (answer === 'no_route') {
      log(
        `The Fleet host has no route to ${describePort(port)}, so nobody has confirmed from outside that it is closed`,
      );
    } else if (hasAnsweredBefore) log(`From the internet, ${describePort(port)} no longer responds`);
    else if (lastAnswer) log(`From the internet, ${describePort(port)} does not respond. It last did at ${lastAnswer}`);
    else {
      log(
        `Fleet's connection to ${describePort(port)} gets no response, and no earlier response is known. So this does not show that it is closed`,
      );
    }
  }
  return judgeSilence(database, job.machineId ?? '', asked);
}

function saveClosed(context: JobContext, lockdown: LockdownMark & Found & Silence, before: LockdownMark) {
  const { id: machineId } = readTarget(context);
  const ports = listPublicPorts(context);
  const unseen = new Set(
    ports.filter(({ host }) => !lockdown.closedAddresses.includes(host)).map(({ family }) => family),
  );
  const isSeen = unseen.size === 0 && ports.length > 0;
  const over = unseen.size > 0 ? ` over ${[...unseen].map((family) => addressFamilyLabels[family]).join(' and ')}` : '';
  return saveFinding(context, (transaction) => {
    saveLockdownState(transaction, machineId, { ...lockdown, hasCheckFinished: true });
    listAccess(transaction, machineId)
      .filter(({ host }) => describeAddress(host).scope !== 'tailnet')
      .forEach(({ id }) => markUnreachable(transaction, id));
    if (lockdown.since === before.since) return;
    const message = isSeen
      ? 'SSH is closed to the internet'
      : `The machine has closed SSH to the internet. Fleet could not confirm that from outside${over}`;
    recordEvent(transaction, { machineId, type: publicSshClosed, message, actor: 'fleet' });
  });
}

export const endSentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export function describeWait({ secondsLeft }: Pick<UndoState, 'secondsLeft'>): string {
  if (secondsLeft === null) return 'soon';
  const seconds = Math.max(0, Math.round(secondsLeft));
  const at = new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  return `in ${Math.floor(seconds / secondsPerMinute)} min ${seconds % secondsPerMinute} s, at ${at}`;
}

/** Leaves open which of both it is: the output of an earlier try is above it, and the last lines can be lost. */
const cutOffText =
  'Fleet stopped partway, so it does not know how this ended. Either the login over Tailscale worked and public SSH is ' +
  'closed for good, or nothing was confirmed: in that case, a machine that had started to close SSH opens it again by itself, at the ' +
  `latest ${longestUndoMinutes} minutes after its last change or restart. Run the job again to finish. Fleet then waits for ` +
  'the undo first\n';

export const explainCutOffLockdown = (transaction: Transaction, jobId: string) =>
  explainCutOff(transaction, { jobId, key: 'lockdown', text: cutOffText });
