import type { Transaction } from '../../server/database/connection';
import { isDiskFull } from '../../server/disk';
import { describeError } from '../../server/log';
import type { Job } from '../../server/jobs/claimJob';
import { fleetSshPort, jobDiskFullProblem, type MachineChange } from '../../shared';
import { runPlaybook, type Variables } from '../ansible';
import { StepFailure, succeeded, succeededWith, type JobContext, type Step } from '../jobContext';
import { describeWait, endSentence, waitForEarlierUndo, waitUntilSettled } from '../lockdown/closePublicSsh';
import { explainCutOff } from '../lockdown/explainCutOff';
import { askFromAnywhere, readUndoState, type UndoState } from '../lockdown/undoState';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { runRoles } from '../setUpMachine/runRoles';
import { proveTailnetLogin } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';
import { confirmAccessCommand, readAccessUndo, readConfirmationNotes, waitForEarlierAccessUndo } from './accessUndo';
import { describeRun, lookAtChange, openChange, undoMinutes } from './previewChange';

const rollback = 'sudo -n /usr/local/sbin/fleet-rollback';
/** The code of both programs when there was nothing to confirm. */
const nothingArmed = 3;
/** The role `sshd` can install packages while its undo waits. */
const sshdUndoMinutes = 15;
/** The role is stopped before its undo runs, because it would go on afterwards with nothing armed. */
const sshdRoleMilliseconds = (sshdUndoMinutes - 1) * 60_000;

interface Undo {
  isArmed: boolean;
  secondsLeft: number | null;
  /** Stands for the undo that ran last. */
  lastUndoAt: string | null;
  /** Why an undo that is due does not work yet, or what the last one could not put back. */
  undoProblem?: string | null;
  sshAfterUndo?: UndoState['sshAfterUndo'];
}

const undoneSentences = {
  open: 'The undo ran, and SSH is open to the internet. Look at the finding about public SSH now: it names the rule. Take that out, then close public SSH again',
  not_known:
    'The undo ran, but the machine could not read whether SSH is closed now. Press "Check now" and look at the finding about public SSH',
} as const;

/** A change that the machine undoes by itself unless Fleet confirms it. */
interface GuardedChange {
  /** Only when the role leaves that to its caller. */
  armCommand?: string;
  variables: Variables;
  read: (context: JobContext, wayIn: WayIn) => Promise<Undo>;
  confirmCommand: string;
}

/** Null for a role that cannot cut off the owner, or that does all of this itself, as `firewall` does. */
function guard(change: MachineChange): GuardedChange | null {
  if (change.type === 'remove_access') {
    return {
      variables: { remove_access_leave_undo_armed: true },
      read: readAccessUndo,
      confirmCommand: confirmAccessCommand,
    };
  }
  if (change.type === 'firewall_rules') {
    return {
      variables: { firewall_rules_leave_undo_armed: true },
      read: readUndoState,
      confirmCommand: `${rollback} confirm firewall_rules`,
    };
  }
  if (change.tag !== 'sshd') return null;
  return {
    armCommand: `${rollback} arm ${sshdUndoMinutes} sshd`,
    variables: { sshd_undo_is_armed: true },
    read: readUndoState,
    confirmCommand: `${rollback} confirm sshd`,
  };
}

/** Makes the change that the owner has seen, and no other one. */
export const applyChange: Step = async (context) => {
  const { log } = context;
  const { change, preview, wayIn } = openChange(context);
  if (!preview) throw new StepFailure('Nobody has seen what this would change');
  await proveBeforeChange(context, wayIn);
  log('Looking once more at what would change');
  const now = await lookAtChange(context, wayIn, change);
  if (now.changes.length === 0) return succeededWith('It was right already, so nothing was changed');
  if (now.hash !== preview.hash) {
    throw new StepFailure(
      'The machine has changed since you saw what would happen, so nothing was changed. Start again and look at the new preview',
    );
  }
  await makeChange(context, wayIn, change);
  return succeeded;
};

/** Waits for the undo of a change that was cut off, then proves that the login works that has to stay. */
export async function proveBeforeChange(context: JobContext, wayIn: WayIn) {
  await waitForEarlierUndo(context, wayIn);
  await waitForEarlierAccessUndo(context, wayIn);
  context.log('Two separate new logins over Tailscale have to work before anything is changed');
  await proveTailnetLogin(context, wayIn, wayIn.access.host);
  await proveTailnetLogin(context, wayIn, wayIn.access.host);
}

/** The caller has called `proveBeforeChange`. */
export async function makeChange(context: JobContext, wayIn: WayIn, change: MachineChange) {
  const guarded = guard(change);
  if (guarded) {
    await changeWithUndo(context, wayIn, change, guarded);
    return;
  }
  await runRoles(context, describeRun(change).tag);
  await proveTailnetLogin(context, wayIn, wayIn.access.host);
}

async function changeWithUndo(
  context: JobContext,
  wayIn: WayIn,
  change: MachineChange,
  { armCommand, variables, read, confirmCommand }: GuardedChange,
) {
  const { log, signal } = context;
  const before = await read(context, wayIn);
  let hasSentConfirmation = false;
  try {
    if (armCommand) {
      const { code, problems } = await readFromMachine(context, wayIn, armCommand);
      if (code !== 0) throw new StepFailure(`The machine did not arm its undo, so nothing was changed: ${problems}`);
    }
    const { tag, variables: ofChange } = describeRun(change);
    const deadline = armCommand ? AbortSignal.timeout(sshdRoleMilliseconds) : null;
    const limited = deadline ? { ...context, signal: AbortSignal.any([signal, deadline]) } : context;
    const running = runPlaybook(limited, {
      ...wayIn,
      tags: [tag],
      variables: {
        ...readVariables(context, wayIn.access),
        ...ofChange,
        ...variables,
        fleet_rollback_minutes: undoMinutes,
      },
      isLoginProvenNext: true,
    });
    await running.catch((error: unknown) => {
      if (!deadline?.aborted || signal.aborted) throw error;
      throw new StepFailure('The change took too long, so Fleet stopped it before the undo of the machine runs');
    });
    log(`Now the login that decides, over a new connection to port ${fleetSshPort}`);
    await proveTailnetLogin(context, wayIn, wayIn.access.host);
    const state = await read(context, wayIn);
    if (!state.isArmed || state.lastUndoAt !== before.lastUndoAt) {
      throw new StepFailure('The undo was no longer armed before Fleet confirmed the change');
    }
    log(`The undo is armed. Without the confirmation of Fleet it runs ${describeWait(state)}`);
    hasSentConfirmation = true;
    const { code, output, problems } = await readFromMachine(context, wayIn, confirmCommand);
    if (code === nothingArmed) throw new StepFailure('The undo ran before Fleet confirmed the change');
    if (code !== 0) throw new StepFailure(`The machine did not accept the confirmation: ${problems}`);
    log('Confirmed. The change stays');
    readConfirmationNotes(output).forEach(log);
  } catch (error) {
    if (signal.aborted) throw error;
    const failure = endSentence(isDiskFull(error) ? jobDiskFullProblem : describeError(error));
    log('That failed, so Fleet looks for what the machine does now');
    const { sentence, isKept } = await followUndo(context, wayIn, { before, read });
    if (!isKept || !hasSentConfirmation) throw new StepFailure(`${failure} ${sentence}`);
    log('The confirmation had reached the machine after all');
  }
}

/** Watches the machine go back, because the owner must know how it is now. Confirms nothing. */
async function followUndo(
  context: JobContext,
  wayIn: WayIn,
  { before, read }: { before: Undo; read: GuardedChange['read'] },
): Promise<{ sentence: string; isKept: boolean }> {
  const first = await askFromAnywhere(context, wayIn, read);
  if (first?.isArmed) context.log(`The undo runs ${describeWait(first)}. Fleet waits for it`);
  const state = first && !first.isArmed ? first : await waitUntilSettled(context, wayIn, read);
  if (!state) {
    return {
      sentence:
        'Fleet cannot log in, so it does not know how the machine is now. The machine undoes a change by itself when nobody ' +
        'confirms it. If you cannot log in either, open the console of the provider and run: sudo fleet-restore-ssh',
      isKept: false,
    };
  }
  if (state.isArmed) {
    return {
      sentence: `The undo on the machine is still armed and has not worked yet. It tries again by itself${state.undoProblem ? `. The reason: ${state.undoProblem}` : ''}`,
      isKept: false,
    };
  }
  if (state.lastUndoAt !== before.lastUndoAt && state.undoProblem) {
    return { sentence: `The machine could not undo all of the change: ${state.undoProblem}`, isKept: false };
  }
  if (state.lastUndoAt !== before.lastUndoAt) {
    context.log('The machine has undone the change');
    return {
      sentence: state.sshAfterUndo
        ? undoneSentences[state.sshAfterUndo]
        : 'The settings from before the change are back',
      isKept: false,
    };
  }
  return { sentence: 'No undo is armed and none has run. Look at the output for what was done', isKept: true };
}

const cutOffText =
  'Fleet stopped in the middle, so it does not know how this ended. Either the change was confirmed and stays, or the machine undoes ' +
  `it by itself, at the latest ${sshdUndoMinutes} minutes after it was made. Run the job again to finish. Fleet then waits for the undo first\n`;

export const explainCutOffChange = (
  transaction: Transaction,
  { id: jobId }: Job,
  key: 'fix_check' | 'change_firewall',
) => explainCutOff(transaction, { jobId, key, text: cutOffText });
