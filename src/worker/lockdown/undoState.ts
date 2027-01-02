import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { machine } from '../../server/database/schema';
import { listAccess, type Access } from '../../server/ssh/access';
import { directRoute } from '../../server/home/homeGateway';
import { listPublicAddresses, type LockdownState, type SshEvidence } from '../../server/ssh/lockdownState';
import { describeAudit } from '../../server/detection/describeAudit';
import { describeAddress } from '../../server/machines/addressScope';
import { defaultSshPort, fleetSshPort } from '../../shared';
import { StepFailure, type JobContext } from '../jobContext';
import { runAudit } from '../setUpMachine/detectMachine';
import { readFromMachine, type WayIn } from '../setUpMachine/login';
import { probeAccess } from '../home/probeAccess';
import { writeSshFiles } from '../ssh';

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
    .object({ finished_at: z.string(), result: z.enum(['restored', 'open', 'incomplete']), ssh: z.string().optional() })
    .nullable(),
});
/** `ssh` of the last run, when SSH could not be opened either. */
const sshDown = 'not open';
/** `ssh` of the last run, when nobody could read what the loaded rules let in. */
const sshNotKnown = 'not known';
const markSchema = z.object({ locked_down: z.boolean(), confirmed_at: z.iso.datetime() });

export type LockdownMark = Pick<LockdownState, 'isLockedDown' | 'since'>;

export interface UndoState {
  readAt: string;
  isArmed: boolean;
  secondsLeft: number | null;
  lastUndoAt: string | null;
  /** The last undo could not put everything back. It stays armed then, or SSH was opened instead. */
  hasUndoFailed: boolean;
  /** After a failed undo, no SSH server answers on the machine. Older versions of the tool do not say it. */
  isSshDown: boolean;
  /** The undo put everything back on a machine whose public SSH was closed, and what it loaded does not keep SSH closed, or nobody knows. */
  sshAfterUndo: 'open' | 'not_known' | null;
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
  if (!undo) throw new StepFailure(`The machine does not report whether an undo is armed. ${problems}`);
  return {
    readAt: new Date().toISOString(),
    isArmed: undo.armed,
    secondsLeft: undo.seconds_left,
    lastUndoAt: undo.last_run?.finished_at ?? null,
    hasUndoFailed: undo.last_run?.result === 'incomplete',
    isSshDown: undo.last_run?.ssh === sshDown,
    sshAfterUndo: undo.last_run?.result === 'open' ? 'open' : undo.last_run?.ssh === sshNotKnown ? 'not_known' : null,
    lockdown: mark?.locked_down
      ? { isLockedDown: true, since: mark.confirmed_at }
      : { isLockedDown: false, since: null },
  };
}

const isOnTailnet = ({ host }: Access) => describeAddress(host).scope === 'tailnet';

/** What a job has learned at addresses where Fleet has no saved login. Such an address gets no row of its own for it. */
interface Tries {
  /** All addresses lead to one SSH server, and servers ban an address after a few refusals. */
  isRefused: boolean;
  /** Ports where something else answers, such as another SSH server on port 22. That says nothing about the other port. */
  otherServers: Set<string>;
}
const triesOfJobs = new WeakMap<JobContext, Tries>();

function readTries(context: JobContext): Tries {
  const tries = triesOfJobs.get(context) ?? { isRefused: false, otherServers: new Set() };
  triesOfJobs.set(context, tries);
  return tries;
}

const nameOf = ({ host, port }: Pick<Access, 'host' | 'port'>) => `${host} ${port}`;

/** The saved logins, the tailnet first. */
const listSavedWays = ({ database }: JobContext, { machineId, username, port }: Access): Access[] =>
  listAccess(database, machineId)
    .filter(
      (access) =>
        access.username === username && access.port === port && access.method === 'fleet_key' && !hasFailed(access),
    )
    .sort((first, second) => Number(isOnTailnet(second)) - Number(isOnTailnet(first)));

/** Not tried again, because servers ban an address after a few refusals. */
const hasFailed = ({ status }: Access) => status === 'refused' || status === 'host_key_changed';

/**
 * Both ports of every public address, without the saved logins. A machine that joined the tailnet with a command has none
 * for any of them. They get the host key that the owner confirmed for this job.
 */
function listOtherWays({ database }: JobContext, access: Access, saved: Access[]): Access[] {
  const { machineId, username } = access;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return [];
  const failed = listAccess(database, machineId).filter((way) => way.username === username && hasFailed(way));
  const leftOut = new Set([...saved, ...failed].map(nameOf));
  return listPublicAddresses(database, target)
    .flatMap(({ address: host }) => [fleetSshPort, defaultSshPort].map((port) => ({ host, port })))
    .filter((way) => !leftOut.has(nameOf(way)))
    .map((way): Access => ({
      ...access,
      ...way,
      id: randomUUID(),
      method: 'fleet_key',
      status: 'untested',
      route: directRoute,
    }));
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
  const tries = readTries(context);
  const saved = listSavedWays(context, wayIn.access);
  const others = listOtherWays(context, wayIn.access, saved);
  const probed = await Promise.all(
    [...saved, ...others].map(async (access) => ({
      access,
      isOpen: (await probeAccess(context, access)) === 'open',
    })),
  );
  for (const { access } of probed.filter(({ isOpen }) => isOpen)) {
    if (others.includes(access) && (tries.isRefused || tries.otherServers.has(nameOf(access)))) continue;
    try {
      // The files of this job know only the host keys of its own way, and not the one of a home gateway.
      const { hostKey } = wayIn.access;
      const files = access.route.kind === 'direct' ? wayIn.files : writeSshFiles(context, { ...access, hostKey });
      return await ask(context, { ...wayIn, access, files });
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      if (error.reason === 'key_refused') tries.isRefused = true;
      if (error.reason === 'host_key_changed') tries.otherServers.add(nameOf(access));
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
