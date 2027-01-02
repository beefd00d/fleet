import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import {
  addressFamilyLabels,
  defaultSshPort,
  fleetSshPort,
  listPorts,
  type AddressFamily,
  type HostingKind,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { event, machine, machineAddress, snapshot } from '../database/schema';
import { describeAddress } from '../machines/addressScope';

type Machine = typeof machine.$inferSelect;

/** The row of `snapshot` that holds what the machine itself says about its lockdown. */
const snapshotKey = 'lockdown';

/** The event of a lockdown that got to its end. */
export const publicSshClosed = 'public_ssh_closed';

const publicTcpPortSchema = z.object({ port: z.number().int(), isFleet: z.boolean() });
/** A TCP port that a rule of UFW lets everybody reach, and whether that rule is Fleet's. */
export type PublicTcpPort = z.infer<typeof publicTcpPortSchema>;

const lockdownStateSchema = z.object({
  /** The mark on the machine. Alone it does not make public SSH closed. */
  isLockedDown: z.boolean(),
  since: z.iso.datetime().nullable(),
  /** The public addresses that Fleet has seen closed: silent on ports that have answered it before. */
  closedAddresses: z.array(z.string()).default([]),
  /** The public addresses that were silent, where a port has never answered Fleet. That can be the network of Fleet's machine. */
  unprovenAddresses: z.array(z.string()).default([]),
  /** Ports that answered from outside although the machine is locked down. */
  openPorts: z.array(z.number().int()).default([]),
  /** Ports that were refused at a look from outside. Something answers there, so nobody can say that they are closed. */
  refusedPorts: z.array(z.object({ host: z.string(), port: z.number().int() })).default([]),
  /** When a later look got no answer from any port in these two lists. Whether they are closed is then not known, because silence can have other reasons. */
  silentAt: z.iso.datetime().nullable().default(null),
  /** Ports on which SSH listens and that the roles have not opened. */
  unexpectedPorts: z.array(z.number().int()).default([]),
  /** Rules of the firewall that let SSH in from elsewhere than the tailnet. */
  openings: z.array(z.string()).default([]),
  /** Ports on which SSH does not listen now, but will after a restart. */
  portsAfterRestart: z.array(z.number().int()).default([]),
  /** Whether the machine said what a restart would open. An older version did not look at that. */
  isRestartChecked: z.boolean().default(false),
  /** The daily look from outside asks them for an SSH server too. */
  publicPorts: z.array(publicTcpPortSchema).default([]),
  /** Why the last check failed. Nothing may call the machine closed until one has got to its end. */
  failure: z.string().nullable().default(null),
  /** False only when `isLockedDown` comes from a job that had changed nothing on the machine yet. */
  mayHaveChanged: z.boolean().default(true),
  /** A job got to its end and found nothing. Without that, what is known is not the whole answer. */
  hasCheckFinished: z.boolean().default(false),
});
export type LockdownState = z.infer<typeof lockdownStateSchema>;
export type NewLockdownState = z.input<typeof lockdownStateSchema>;

/** What a machine says about its own SSH server and firewall. Null is for what it did not say. */
export interface SshEvidence {
  /** Where SSH listens, except on the machine itself. */
  sshPorts: number[] | null;
  openings: { family: AddressFamily; rule: string; source: string | null }[] | null;
  /** Where SSH will listen after a restart. An older `fleet-audit` does not say it, and then it is null. */
  portsAtStart: number[] | null;
  publicPorts: PublicTcpPort[];
  /** The machine tried to say more and could not. An older `fleet-audit` that does not know a check is no reason. */
  hasUnread: boolean;
}
export type Found = Pick<
  LockdownState,
  'unexpectedPorts' | 'openings' | 'portsAfterRestart' | 'isRestartChecked' | 'publicPorts'
>;
export interface DetectedLockdown extends SshEvidence {
  isLockedDown: boolean;
  since: string | null;
  /** The ports in the settings of the SSH server. */
  configuredPorts: number[];
}

/** At home a rule for a private network is the owner's way in from there. */
const isPrivateSource = (source: string | null) =>
  source !== null && describeAddress(source.split('/')[0] ?? '').scope === 'private';

/** What on the machine itself speaks against a closed SSH. Null when the machine did not say everything. */
export function findOpenings(
  { sshPorts, openings, portsAtStart, publicPorts, hasUnread }: SshEvidence,
  hosting: HostingKind,
  expectedPorts: readonly number[] = [fleetSshPort],
): Found | null {
  if (!sshPorts || !openings || hasUnread) return null;
  return {
    unexpectedPorts: sshPorts.filter((port) => !expectedPorts.includes(port)),
    openings: openings
      .filter(({ source }) => !(hosting === 'home' && isPrivateSource(source)))
      .map(({ family, rule }) => `${addressFamilyLabels[family]}: ${rule}`),
    portsAfterRestart: (portsAtStart ?? []).filter((port) => !expectedPorts.includes(port) && !sshPorts.includes(port)),
    isRestartChecked: Boolean(portsAtStart),
    publicPorts,
  };
}

export const describePort = ({ host, port }: PublicPort) => `port ${port} of ${host}`;

export const describeRefusals = (ports: PublicPort[]) =>
  `Connections from outside to ${ports.map(describePort).sort().join(' and ')} were refused, so something responds there: ` +
  'either the firewall lets them through to a machine where nothing is listening, or a firewall rejects them itself. Fleet cannot tell which.';

export const hiddenRuleAdvice =
  'A rule that Fleet did not find lets the internet in. "sudo ufw status" and /etc/ufw/before.rules on the machine can show it.';

/** What was found and what to do, as sentences, or null when nothing was. */
export function explainOpenings({
  unexpectedPorts,
  openings,
  portsAfterRestart,
}: Omit<Found, 'isRestartChecked' | 'publicPorts'>) {
  const problems: string[] = [];
  if (unexpectedPorts.length > 0) {
    problems.push(
      `SSH also listens on ${listPorts(unexpectedPorts)}. To see the program that listens there, run on the machine: sudo ss -Hltnp. ` +
        'Turn it off, then close public SSH again.',
    );
  }
  if (portsAfterRestart.length > 0) {
    problems.push(
      `After the next restart SSH also listens on ${listPorts(portsAfterRestart)}. To see what starts with the machine, run on it: ` +
        'systemctl list-unit-files --state=enabled. Turn it off with "sudo systemctl disable", then close public SSH again.',
    );
  }
  if (openings.length > 0) {
    problems.push(
      `The firewall lets SSH in with these rules, now or after its next start: ${openings.join('; ')}. Remove them where they were created, for example with ` +
        '"sudo ufw delete" or in /etc/ufw/before.rules and /etc/ufw/before6.rules, then close public SSH again.',
    );
  }
  return problems.length > 0 ? problems.join(' ') : null;
}

/** The addresses that a stranger can try. At home the public IPv4 address belongs to the router. */
export const listPublicAddresses = (database: Reader, { id, hosting }: Pick<Machine, 'id' | 'hosting'>) =>
  database
    .select({ address: machineAddress.address, family: machineAddress.family })
    .from(machineAddress)
    .where(
      and(eq(machineAddress.machineId, id), eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active')),
    )
    .all()
    .filter(({ family }) => hosting !== 'home' || family === 'ipv6');

const ofMachine = (machineId: string) => and(eq(snapshot.machineId, machineId), eq(snapshot.integration, snapshotKey));

export function saveLockdownState(
  database: Pick<Database, 'insert'>,
  machineId: string,
  payload: NewLockdownState,
  fetchedAt = new Date(),
) {
  const values = { payload: { ...payload }, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: snapshotKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** Null when the machine has not said it yet, or something was changed and its answer did not arrive. */
export function readLockdownState(database: Reader, machineId: string): (LockdownState & { seenAt: Date }) | null {
  const row = database
    .select({ payload: snapshot.payload, seenAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(ofMachine(machineId))
    .get();
  const state = lockdownStateSchema.safeParse(row?.payload).data;
  return row && state ? { ...state, seenAt: row.seenAt } : null;
}

/**
 * Whether Fleet has closed the machine at some time. Not for one at home: when it is open, the router usually still keeps
 * the internet away.
 */
const wasClosedBefore = (database: Reader, machineId: string): boolean =>
  database
    .select({ id: event.id })
    .from(event)
    .innerJoin(machine, eq(event.machineId, machine.id))
    .where(and(eq(event.machineId, machineId), eq(event.type, publicSshClosed), ne(machine.hosting, 'home')))
    .limit(1)
    .get() !== undefined;

/**
 * The machines where a port of SSH has answered from outside since a job closed it or tried to, or that have gone back. `isSilentNow` when
 * the last look got no answer any more.
 */
export const listMachinesReachedFromOutside = (database: Reader): { machineId: string; isSilentNow: boolean }[] =>
  database
    .select({ machineId: snapshot.machineId, payload: snapshot.payload })
    .from(snapshot)
    .where(eq(snapshot.integration, snapshotKey))
    .all()
    .flatMap(({ machineId, payload }) => {
      const state = lockdownStateSchema.safeParse(payload).data;
      const isReached =
        state && (state.isLockedDown ? state.openPorts.length > 0 : wasClosedBefore(database, machineId));
      return isReached ? [{ machineId, isSilentNow: state.isLockedDown && state.silentAt !== null }] : [];
    });

const lookedAtPorts = [defaultSshPort, fleetSshPort];

/** The ports that were open at the last look, or that the machine has opened again. */
function readOpenPorts(database: Reader, machineId: string): number[] {
  const saved = readLockdownState(database, machineId);
  if (!saved || saved.isLockedDown || saved.openPorts.length > 0) return saved?.openPorts ?? [];
  return wasClosedBefore(database, machineId) ? lookedAtPorts : [];
}

export const forgetLockdownState = (database: Pick<Database, 'delete'>, machineId: string) =>
  database.delete(snapshot).where(ofMachine(machineId)).run();

/** The row of `snapshot` that says when each port of SSH last answered Fleet from outside. It outlives every state above. */
const answersKey = 'public_ssh_answers';
const answersSchema = z.record(z.string(), z.iso.datetime());

export interface PublicPort {
  host: string;
  port: number;
}
/** What the last looks from outside have to take back before SSH is closed again. */
const listAnswered = ({ openPorts, refusedPorts }: Pick<LockdownState, 'openPorts' | 'refusedPorts'>) => [
  ...new Set([...openPorts, ...refusedPorts.map(({ port }) => port)]),
];

const nameOfPort = ({ host, port }: PublicPort) => `${host} ${port}`;

/** When a port last answered Fleet, also with a refusal, or null when it never has. Only after that does silence say anything. */
export function readLastAnswers(database: Reader, machineId: string): (port: PublicPort) => string | null {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, answersKey)))
    .get();
  const answers = answersSchema.safeParse(row?.payload).data ?? {};
  return (port) => answers[nameOfPort(port)] ?? null;
}

/** `lost` are the ports that did not answer although nothing had closed them: Fleet cannot see those any more. */
export function saveAnswers(
  database: Reader & Pick<Database, 'insert'>,
  machineId: string,
  { answered, lost }: { answered: PublicPort[]; lost: PublicPort[] },
) {
  if (answered.length + lost.length === 0) return;
  const fetchedAt = new Date();
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, answersKey)))
    .get();
  const answers = new Map(Object.entries(answersSchema.safeParse(row?.payload).data ?? {}));
  answered.forEach((port) => answers.set(nameOfPort(port), fetchedAt.toISOString()));
  lost.forEach((port) => answers.delete(nameOfPort(port)));
  const values = { payload: Object.fromEntries(answers), fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: answersKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** What the internet reached of the ports 22 and 5822 at the end of a job that failed. */
interface LastLook {
  openPorts: number[];
  /** Only then does silence mean something. Otherwise it can come from the network of Fleet. */
  hasLoggedIn: boolean;
}
export const noLook: LastLook = { openPorts: [], hasLoggedIn: false };

/**
 * Until a check gets to its end, nothing that the machine says about itself makes it closed again. Ports that were open
 * before still count as open until a look has shown something else. `mayHaveChanged` once the job has begun to change the machine.
 */
export function saveUnfinishedCheck(
  database: Reader & Pick<Database, 'insert'>,
  machineId: string,
  failure: string,
  { openPorts: answering, hasLoggedIn, mayHaveChanged = false }: LastLook & { mayHaveChanged?: boolean } = noLook,
) {
  const saved = readLockdownState(database, machineId);
  const kept = readOpenPorts(database, machineId).filter((port) => !hasLoggedIn || !lookedAtPorts.includes(port));
  const openPorts = [...new Set([...kept, ...answering])].sort((first, second) => first - second);
  saveLockdownState(database, machineId, {
    isLockedDown: true,
    since: null,
    failure,
    openPorts,
    // What an earlier job did is still true.
    mayHaveChanged: mayHaveChanged || Boolean(saved?.isLockedDown && saved.mayHaveChanged),
  });
}

/**
 * Saves what the machine says about itself. That never makes it closed, because nobody has looked from outside: a state
 * that was proven before stays as it is with its date, as long as the machine says nothing else.
 */
export function saveDetectedLockdown(
  database: Reader & Pick<Database, 'insert' | 'delete'>,
  { id, hosting }: Pick<Machine, 'id' | 'hosting'>,
  { isLockedDown, since, ...evidence }: DetectedLockdown,
  seenAt: Date,
) {
  const saved = readLockdownState(database, id);
  // Also with another date: nobody has looked from outside since.
  const openPorts = saved?.isLockedDown ? saved.openPorts : [];
  const refusedPorts = saved?.isLockedDown ? saved.refusedPorts : [];
  const silentAt = saved?.silentAt ?? null;
  if (!isLockedDown) {
    // In the middle of a job this is no news, and the job needs the ports again.
    saveLockdownState(database, id, { isLockedDown, since, openPorts }, seenAt);
    return;
  }
  const known = saved?.isLockedDown && saved.since === since ? saved : null;
  const failure = saved?.failure ?? null;
  const found = findOpenings(evidence, hosting);
  if (!found) {
    // A port that has answered stays open until somebody looks from outside again.
    if (openPorts.length + refusedPorts.length === 0 && !failure) forgetLockdownState(database, id);
    return;
  }
  const hasFound = explainOpenings(found) !== null;
  const hadFound = known && explainOpenings(known) !== null;
  if (known && !hasFound && !hadFound) return;
  // Whatever lets SSH in now can have come after the last look from outside.
  saveLockdownState(
    database,
    id,
    { isLockedDown, since, openPorts, refusedPorts, silentAt, failure, ...found },
    seenAt,
  );
}

export interface PortSeenFromOutside extends PublicPort {
  answer: 'open' | 'refused' | 'silent' | 'no_route';
}

/** The addresses of which every port was asked and stayed silent. Only an earlier answer of each port makes that a proof. */
export function judgeSilence(database: Reader, machineId: string, looked: readonly PortSeenFromOutside[]) {
  const readLastAnswer = readLastAnswers(database, machineId);
  const ofHost = (host: string) => looked.filter((port) => port.host === host);
  const silent = [...new Set(looked.map(({ host }) => host))].filter((host) =>
    ofHost(host).every(({ answer }) => answer === 'silent'),
  );
  const isProven = (host: string) => ofHost(host).every((port) => readLastAnswer(port) !== null);
  return {
    closedAddresses: silent.filter(isProven),
    unprovenAddresses: silent.filter((host) => !isProven(host)),
  };
}

/** Every port that was open or refused was asked again, also at each address where it has answered, and none of them answered. */
export function areSilentNow(
  database: Reader,
  machineId: string,
  state: Pick<LockdownState, 'openPorts' | 'refusedPorts'>,
  looked: readonly PortSeenFromOutside[],
): boolean {
  const answered = listAnswered(state);
  const readLastAnswer = readLastAnswers(database, machineId);
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const addresses = target ? listPublicAddresses(database, target).map(({ address }) => address) : [];
  const answerOf = (host: string, port: number) => looked.find((one) => one.host === host && one.port === port)?.answer;
  const isSilent = (port: number) => {
    const hosts = addresses.filter(
      (host) => answerOf(host, port) !== undefined || readLastAnswer({ host, port }) !== null,
    );
    return hosts.length > 0 && hosts.every((host) => answerOf(host, port) === 'silent');
  };
  return answered.length > 0 && answered.every(isSilent);
}

/**
 * Takes back that SSH is open or was refused, after one check in which Fleet logged in, the machine said that nothing lets SSH in, and the
 * ports that had answered did not answer from outside. That is as much as **Close public SSH** knows when it says that SSH is closed.
 */
export function saveClosedAgain(
  database: Reader & Pick<Database, 'insert'>,
  { id, hosting }: Pick<Machine, 'id' | 'hosting'>,
  { isLockedDown, since, ...evidence }: DetectedLockdown,
  looked: readonly PortSeenFromOutside[],
  seenAt: Date,
) {
  const saved = readLockdownState(database, id);
  if (!isLockedDown || !saved?.isLockedDown || listAnswered(saved).length === 0) return;
  const ofSsh = looked.filter(({ port }) => lookedAtPorts.includes(port));
  if (ofSsh.some(({ answer }) => answer === 'open' || answer === 'refused')) return;
  const found = findOpenings(evidence, hosting);
  if (!found || explainOpenings(found) || !areSilentNow(database, id, saved, looked)) return;
  const silence = judgeSilence(database, id, ofSsh);
  saveLockdownState(database, id, { isLockedDown, since, ...silence, ...found, hasCheckFinished: true }, seenAt);
}
