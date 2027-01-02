import { and, eq, gt, like, or } from 'drizzle-orm';
import { z } from 'zod';
import { defaultSshPort, fleetSshPort, isProxmoxNode, readAuditCheck } from '../../shared';
import { readActual } from '../checks/compare';
import { isOpeningToInternet, isReachable } from '../checks/judges/ssh';
import { placeOf, type Observation, type Subject } from '../checks/observation';
import type { Database, Reader } from '../database/connection';
import { event, snapshot, type checkResult } from '../database/schema';
import { publicSshClosed, readLockdownState } from './lockdownState';

/**
 * Whether public SSH of a machine was ever closed. Only then can it be open again. `not_seen`: the machine has no mark of a lockdown, and
 * nobody could look yet whether SSH is open. `unknown`: not even that can be told, which counts as if it was closed.
 */
export type PublicSshHistory = 'closed_before' | 'never_closed' | 'not_seen' | 'unknown';

/** The row of `snapshot` that keeps it. Once it says `closed_before`, nothing on the machine can change that. */
const historyKey = 'public_ssh_history';
const historySchema = z.object({
  history: z.enum(['closed_before', 'never_closed', 'not_seen']),
  /** Each address and port that answered from outside since it was closed last, as `placeOf` writes it. */
  openPlaces: z.array(z.string()).default([]),
  /**
   * Whether it was closed when somebody could tell last, also when the finding about it could not end. `from_outside`: nothing answered there,
   * although a rule on the machine lets SSH in, such as behind the firewall of a provider.
   */
  closed: z.enum(['fully', 'from_outside']).nullable().default(null),
  /** The first of the looks in a row in which nothing answered from outside. A check in which nobody looked does not end it. */
  silentSince: z.string().nullable().default(null),
  /** When the last lockdown was confirmed, as the machine says, or `none`. Null while it did not say it. */
  lockdownMark: z.string().nullable().default(null),
  /** What already looked closed on the machine while SSH answered from outside, such as through a container. It proves nothing then. */
  signsWhileOpen: z.array(z.enum(['firewall', 'port_22'])).default([]),
});
type SavedHistory = z.infer<typeof historySchema>;
type SavedRow = SavedHistory & { fetchedAt: Date };
/**
 * Before this row existed: how the event began when the finding about public SSH ended, or the one about port 22, which ends with the
 * lockdown.
 */
const closedAgainMessages = [
  'As expected again, Public SSH is closed%',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22;%',
];

function readSaved(database: Reader, machineId: string): SavedRow | null {
  const row = database
    .select({ payload: snapshot.payload, fetchedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, historyKey)))
    .get();
  const saved = historySchema.safeParse(row?.payload).data;
  return row && saved ? { ...saved, fetchedAt: row.fetchedAt } : null;
}

export function readPublicSshHistory(database: Reader, machineId: string): PublicSshHistory {
  return readSaved(database, machineId)?.history ?? 'unknown';
}

function save(database: Pick<Database, 'insert'>, machineId: string, { fetchedAt, ...payload }: SavedRow) {
  const values = { payload, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: historyKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

const hasClosedItSince = (database: Reader, machineId: string, since: Date) =>
  database
    .select({ id: event.id })
    .from(event)
    .where(and(eq(event.machineId, machineId), eq(event.type, publicSshClosed), gt(event.createdAt, since)))
    .limit(1)
    .get() !== undefined;

const hasClosedEvent = (database: Reader, machineId: string) =>
  database
    .select({ id: event.id })
    .from(event)
    .where(
      and(
        eq(event.machineId, machineId),
        or(
          eq(event.type, publicSshClosed),
          and(
            eq(event.type, 'check_changed'),
            or(...closedAgainMessages.map((message) => like(event.message, message))),
          ),
        ),
      ),
    )
    .limit(1)
    .get() !== undefined;

type PreviousResult = typeof checkResult.$inferSelect | undefined;

interface PublicSshCheck {
  machine: Pick<Subject['machine'], 'id' | 'hosting'>;
  roleCode: string | null;
  audit: Subject['audit'];
  outside: Subject['outside'];
  publicAddresses: Subject['publicAddresses'];
  now: Date;
}

function isClosedByFirewall(audit: Subject['audit'], machine: Pick<Subject['machine'], 'hosting'>): boolean {
  const openings = 'sections' in audit ? readAuditCheck(audit, 'firewall.ssh_openings') : null;
  return openings?.status === 'known' && !openings.value.some((opening) => isOpeningToInternet(opening, machine));
}

/** Until the lockdown, the SSH server listens on both ports. Where only 5822 was open, that it listens there alone is nothing new. */
function isLikeAfterLockdown({ audit, machine }: PublicSshCheck, openPlaces: string[]): boolean {
  if (!('sections' in audit)) return false;
  const listening = readAuditCheck(audit, 'ssh.listening');
  const openings = readAuditCheck(audit, 'firewall.ssh_openings');
  if (listening.status !== 'known') return false;
  // Such as at home, where a rule counts only with a known address.
  if (openings.status === 'known' && openings.value.some((opening) => isOpeningToInternet(opening, machine)))
    return false;
  const ports = listening.value.filter(({ scope }) => isReachable(scope)).map(({ port }) => port);
  const wasPort22Open = openPlaces.length === 0 || openPlaces.some((place) => place.endsWith(` ${defaultSshPort}`));
  return wasPort22Open && ports.includes(fleetSshPort) && !ports.includes(defaultSshPort);
}

/**
 * Which places that were open nobody tried this time. An address that the machine no longer has is not waited for.
 */
function listUntried(openPlaces: string[], { outside, publicAddresses }: PublicSshCheck): string[] {
  const tried = new Set(outside.answers.map(placeOf));
  return openPlaces.filter(
    (place) => !tried.has(place) && publicAddresses.some(({ address }) => place.startsWith(`${address} `)),
  );
}

/** What the machine says about its SSH server tells nothing about another port that leads to one, such as through a proxy. */
const isOfOwnServer = (place: string) => [defaultSshPort, fleetSshPort].some((port) => place.endsWith(` ${port}`));

/** Each address was tried, no port answered, not even with a refusal, and the machine itself works. */
const isSilentFromOutside = ({ audit, outside, publicAddresses }: PublicSshCheck) =>
  'sections' in audit &&
  publicAddresses.length > 0 &&
  outside.answers.every(({ answer }) => answer === 'silent') &&
  publicAddresses.every(({ address }) => outside.answers.some((answer) => answer.address === address));

const noMark = 'none';
/** One look that gets no answer can have failed by itself, and a quick and a full check can follow each other at once. */
const silenceMilliseconds = 45 * 60_000;

/**
 * Judges it again from a new check of `ssh_public_ports`, and saves it. `previous` is the result before this one. Only a check that saw SSH
 * open can say that it was never closed, and only when none before it saw it closed. `isReopened`: it was closed since the owner was told of
 * it or accepted it, so it is news, whatever `previous` says.
 */
export function updatePublicSshHistory(
  database: Reader & Pick<Database, 'insert'>,
  check: PublicSshCheck,
  { found, previous }: { found: Observation; previous: PreviousResult },
): { history: PublicSshHistory; isReopened: boolean } {
  const { machine, roleCode, audit, outside, publicAddresses, now } = check;
  const { id } = machine;
  const saved = readSaved(database, id);
  const answer = 'sections' in audit ? readAuditCheck(audit, 'recovery.lockdown') : null;
  const lockdown = answer?.status === 'known' ? answer.value : null;
  const isOpen = found.items.length > 0;
  const answered = found.items.flatMap(({ answeredAt = [] }) => answeredAt);
  // At home the rules for IPv4 are left out, so without another address nothing was looked at.
  const isNothingToSee = machine.hosting === 'home' && publicAddresses.length === 0;
  const wasSeenOpen = saved?.history === 'never_closed' || Boolean(saved?.openPlaces.length);
  const readMark = () =>
    (lockdown?.locked_down ? lockdown.confirmed_at : lockdown && noMark) ?? saved?.lockdownMark ?? null;
  const lockdownMark = readMark();
  const isLockedDownAgain =
    Boolean(saved?.lockdownMark) && lockdownMark !== noMark && lockdownMark !== saved?.lockdownMark;
  const openPlaces = saved?.openPlaces ?? [];
  const untried = listUntried(openPlaces, check);
  const isSilent = isSilentFromOutside(check);
  const silentSince = isSilent
    ? (saved?.silentSince ?? now.toISOString())
    : outside.answers.length > 0
      ? null
      : (saved?.silentSince ?? null);
  const isSilentForLong =
    isSilent && silentSince !== null && now.getTime() - Date.parse(silentSince) >= silenceMilliseconds;
  const signs = [
    ...(isClosedByFirewall(audit, machine) ? (['firewall'] as const) : []),
    ...(isLikeAfterLockdown(check, openPlaces) ? (['port_22'] as const) : []),
  ];
  const isSeenClosed =
    !isOpen &&
    untried.every(isOfOwnServer) &&
    (signs.some((sign) => !saved?.signsWhileOpen.includes(sign)) ||
      // A restart or a look at another address must not turn a machine that is open into one that was closed.
      (wasSeenOpen ? untried.length === 0 && isSilentForLong : outside.answers.length > 0));
  const isReopened =
    saved !== null &&
    isOpen &&
    (saved.closed === 'fully' ||
      (saved.closed === 'from_outside' && answered.length > 0) ||
      (saved.history !== 'closed_before' && Boolean(lockdown?.locked_down)) ||
      isLockedDownAgain ||
      hasClosedItSince(database, id, saved.fetchedAt));

  const judgeClosed = (): SavedHistory['closed'] => {
    if (isSeenClosed) return 'fully';
    if (answered.length > 0 || isReopened) return null;
    return isOpen && isSilentForLong ? 'from_outside' : (saved?.closed ?? null);
  };
  const closed = judgeClosed();
  const judgeSignsWhileOpen = () => {
    if (closed) return [];
    return answered.length > 0 ? signs : (saved?.signsWhileOpen ?? []);
  };
  const row = {
    // After an answer, a place that was tried and did not answer is closed.
    openPlaces: closed ? [] : answered.length > 0 ? [...new Set([...untried, ...answered])] : openPlaces,
    closed,
    silentSince,
    lockdownMark,
    signsWhileOpen: judgeSignsWhileOpen(),
    fetchedAt: now,
  };
  const wasOpen = Boolean(previous && (readActual(previous).items.length > 0 || previous.differences?.length));
  if (
    saved?.history === 'closed_before' ||
    isReopened ||
    // The copy of the open state outlives the mark that the undo takes away.
    (lockdown !== null && (lockdown.locked_down || lockdown.restore_goes_back_to !== null)) ||
    isSeenClosed ||
    // From a version that did not save this: it can have seen SSH closed.
    (saved === null && previous && !wasOpen && !isNothingToSee) ||
    readLockdownState(database, id)?.isLockedDown ||
    hasClosedEvent(database, id)
  ) {
    save(database, id, { history: 'closed_before', ...row });
    return { history: 'closed_before', isReopened };
  }
  // A node closes SSH with the firewall of Proxmox, which leaves no such mark.
  const isUnmarked = lockdown !== null && !isProxmoxNode(roleCode);
  if (saved?.history === 'never_closed' || (isOpen && isUnmarked)) {
    save(database, id, { history: 'never_closed', ...row });
    return { history: 'never_closed', isReopened };
  }
  if (isOpen) return { history: 'unknown', isReopened };
  save(database, id, { history: 'not_seen', ...row });
  return { history: isUnmarked ? 'not_seen' : 'unknown', isReopened };
}
