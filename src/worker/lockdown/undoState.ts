import { z } from 'zod';
import { listAccess, type Access } from '../../server/ssh/access';
import type { LockdownState, SshEvidence } from '../../server/ssh/lockdownState';
import { describeAudit } from '../../server/detection/describeAudit';
import { describeAddress } from '../../server/machines/addressScope';
import { StepFailure, type JobContext } from '../jobContext';
import { runAudit } from '../setUpMachine/detectMachine';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { probePort } from '../ssh';

const withoutSudo = 9;
/** A machine without the undo tool has nothing armed. Without sudo it gives no answer, because that says nothing about the undo. `status` of `fleet-rollback` in `bootstrap/` prints the same form. */
const readStateCommand =
  `sudo -n true || exit ${withoutSudo}; if sudo -n test -x /usr/local/sbin/fleet-rollback; then sudo -n /usr/local/sbin/fleet-rollback status; ` +
  `else echo '{"armed":false,"seconds_left":null,"last_run":null}'; fi; ` +
  `cat /etc/ansible/facts.d/fleet_lockdown.fact 2> /dev/null || true`;

const undoSchema = z.object({
  armed: z.boolean(),
  seconds_left: z.number().nullable(),
  last_run: z
    .object({ finished_at: z.string(), result: z.enum(['restored', 'incomplete']), ssh: z.string().optional() })
    .nullable(),
});
/** `ssh` of the last run, when SSH could not be opened either. */
const sshDown = 'not open';
const markSchema = z.object({ locked_down: z.boolean(), confirmed_at: z.iso.datetime() });

export type LockdownMark = Pick<LockdownState, 'isLockedDown' | 'since'>;

export interface UndoState {
  isArmed: boolean;
  secondsLeft: number | null;
  lastUndoAt: string | null;
  /** The last undo could not put everything back. It stays armed then, or SSH was opened instead. */
  hasUndoFailed: boolean;
  /** After a failed undo, no SSH server answers on the machine. Older versions of the tool do not say it. */
  isSshDown: boolean;
  /** What `fleet-rollback confirm lockdown` left behind. */
  lockdown: LockdownMark;
}

/** What the machine itself says about its undo and its lockdown. */
export async function readUndoState(context: JobContext, wayIn: WayIn): Promise<UndoState> {
  const { code, output, problems } = await readFromMachine(context, wayIn, readStateCommand);
  if (code === withoutSudo) throw new StepFailure(`${wayIn.access.username} cannot use sudo: ${problems}`);
  // Only lines of the expected form, because some providers print a greeting.
  const answers = output.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });
  const undo = answers.map((answer) => undoSchema.safeParse(answer).data).find(Boolean);
  const mark = answers.map((answer) => markSchema.safeParse(answer).data).find(Boolean);
  if (!undo) throw new StepFailure(`The machine does not say whether an undo is armed. ${problems}`);
  return {
    isArmed: undo.armed,
    secondsLeft: undo.seconds_left,
    lastUndoAt: undo.last_run?.finished_at ?? null,
    hasUndoFailed: undo.last_run?.result === 'incomplete',
    isSshDown: undo.last_run?.ssh === sshDown,
    lockdown: mark?.locked_down
      ? { isLockedDown: true, since: mark.confirmed_at }
      : { isLockedDown: false, since: null },
  };
}

const isOnTailnet = ({ host }: Access) => describeAddress(host).scope === 'tailnet';

/**
 * Asks the machine over whichever way answers, the tailnet first. After an undo that can be the public address only. Null
 * when none does. A login that was refused once is not tried again, because servers ban an address after a few.
 */
export async function askFromAnywhere<Answer>(
  context: JobContext,
  wayIn: WayIn,
  ask: (context: JobContext, wayIn: WayIn) => Promise<Answer>,
): Promise<Answer | null> {
  const { database, signal } = context;
  const { machineId, username, port } = wayIn.access;
  const ways = listAccess(database, machineId)
    .filter(
      (access) =>
        access.username === username &&
        access.port === port &&
        access.method === 'fleet_key' &&
        access.status !== 'refused' &&
        access.status !== 'host_key_changed',
    )
    .sort((first, second) => Number(isOnTailnet(second)) - Number(isOnTailnet(first)));
  for (const access of ways) {
    if ((await probePort(access.host, access.port, signal)) !== 'open') continue;
    try {
      return await ask(context, { ...wayIn, access });
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
    }
  }
  return null;
}

/** Which ports SSH listens on and which rules let it in, as the machine says it now. */
export async function readSshEvidence(context: JobContext, wayIn: WayIn): Promise<SshEvidence> {
  return describeEvidence(await runAudit(context, wayIn));
}

export const describeEvidence = (audit: unknown): SshEvidence =>
  describeAudit(audit)?.ssh ?? {
    sshPorts: null,
    openings: null,
    portsAtStart: null,
    publicPorts: [],
    hasUnread: false,
  };
