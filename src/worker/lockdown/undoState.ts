import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { machine } from '../../server/database/schema';
import { findAccess, listAccess, saveAccess, setAccessStatus, type Access } from '../../server/ssh/access';
import { listPublicAddresses, type LockdownState, type SshEvidence } from '../../server/ssh/lockdownState';
import { describeAudit } from '../../server/detection/describeAudit';
import { describeAddress } from '../../server/machines/addressScope';
import { defaultSshPort, fleetSshPort } from '../../shared';
import { StepFailure, type JobContext } from '../jobContext';
import { saveFinding } from '../saveFinding';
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

type Way = Pick<Access, 'machineId' | 'host' | 'port' | 'username'>;

const isOnTailnet = ({ host }: Way) => describeAddress(host).scope === 'tailnet';

/** A login that was refused once is not tried again, because servers ban an address after a few. */
const isGivenUp = ({ status }: Access) => status === 'refused' || status === 'host_key_changed';

/**
 * Where the machine can answer the user of this login, the tailnet first. That is more than the saved logins: a machine
 * that joined the tailnet with a command has none for its public addresses.
 */
function listWaysBack({ database }: JobContext, { machineId, username, port }: Access): Way[] {
  const saved = listAccess(database, machineId).filter((access) => access.username === username);
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const addresses = target ? listPublicAddresses(database, target) : [];
  const ways: Way[] = [
    ...saved.filter((access) => access.port === port),
    ...addresses.flatMap(({ address: host }) =>
      [fleetSshPort, defaultSshPort].map((publicPort) => ({ machineId, host, port: publicPort, username })),
    ),
  ];
  const isSame = (first: Way) => (second: Way) => first.host === second.host && first.port === second.port;
  return ways
    .filter((way, index) => ways.findIndex(isSame(way)) === index)
    .filter(({ host }) => !saved.some((access) => access.host === host && isGivenUp(access)))
    .filter((way) => (saved.find(isSame(way))?.method ?? 'fleet_key') === 'fleet_key')
    .sort((first, second) => Number(isOnTailnet(second)) - Number(isOnTailnet(first)));
}

/**
 * Asks the machine over whichever way answers. After an undo that can be a public address only. Null when none does. Every
 * login accepts only the host key that the owner confirmed for this job, also at an address where Fleet has never logged in.
 */
export async function askFromAnywhere<Answer>(
  context: JobContext,
  wayIn: WayIn,
  ask: (context: JobContext, wayIn: WayIn) => Promise<Answer>,
): Promise<Answer | null> {
  const { database, signal } = context;
  const { hostKey } = wayIn.access;
  const probed = await Promise.all(
    listWaysBack(context, wayIn.access).map(async (way) => ({
      way,
      answer: await probePort(way.host, way.port, signal),
    })),
  );
  const givenUpHosts = new Set<string>();
  for (const { way } of probed.filter(({ answer }) => answer === 'open')) {
    if (givenUpHosts.has(way.host)) continue;
    // A row of its own, so that a refusal is remembered.
    if (!findAccess(database, way)) {
      await saveFinding(
        context,
        (transaction) => void saveAccess(transaction, way, { method: 'fleet_key', status: 'untested', hostKey }),
      );
    }
    const access = findAccess(database, way);
    if (!access) continue;
    try {
      const answer = await ask(context, { ...wayIn, access });
      if (access.status === 'untested') {
        await saveFinding(context, (transaction) => void setAccessStatus(transaction, access.id, 'working'));
      }
      return answer;
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      const after = findAccess(database, way);
      if (after && isGivenUp(after)) givenUpHosts.add(way.host);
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
