import { and, eq, like, or } from 'drizzle-orm';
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
  /** With `never_closed`: each address and port that ever answered from outside, as `placeOf` writes it. */
  openPlaces: z.array(z.string()).default([]),
});
type SavedHistory = z.infer<typeof historySchema>;
/**
 * Before this row existed: how the event began when the finding about public SSH ended, or the one about port 22, which ends with the
 * lockdown.
 */
const closedAgainMessages = [
  'As expected again, Public SSH is closed%',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22;%',
];

function readSaved(database: Reader, machineId: string): SavedHistory | null {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, historyKey)))
    .get();
  return historySchema.safeParse(row?.payload).data ?? null;
}

export function readPublicSshHistory(database: Reader, machineId: string): PublicSshHistory {
  return readSaved(database, machineId)?.history ?? 'unknown';
}

function save(
  database: Pick<Database, 'insert'>,
  machineId: string,
  { history, openPlaces = [], fetchedAt }: z.input<typeof historySchema> & { fetchedAt: Date },
) {
  const values = { payload: { history, openPlaces }, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: historyKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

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

/** Until the lockdown, the SSH server listens on both ports. */
function isLikeAfterLockdown(audit: Subject['audit']): boolean {
  const listening = 'sections' in audit ? readAuditCheck(audit, 'ssh.listening') : null;
  if (listening?.status !== 'known') return false;
  const ports = listening.value.filter(({ scope }) => isReachable(scope)).map(({ port }) => port);
  return ports.includes(fleetSshPort) && !ports.includes(defaultSshPort);
}

/** An address that the machine no longer has is not waited for. */
function isSilentWhereOpen(
  openPlaces: string[],
  { audit, outside, publicAddresses }: Pick<PublicSshCheck, 'audit' | 'outside' | 'publicAddresses'>,
): boolean {
  if (!('sections' in audit) || outside.answers.length === 0) return false;
  const tried = new Set(outside.answers.map(placeOf));
  return openPlaces.every(
    (place) => tried.has(place) || !publicAddresses.some(({ address }) => place.startsWith(`${address} `)),
  );
}

/**
 * Judges it again from a new check of `ssh_public_ports`, and saves it. `previous` is the result before this one. Only a check that saw SSH
 * open can say that it was never closed, and only when none before it saw it closed.
 */
export function updatePublicSshHistory(
  database: Reader & Pick<Database, 'insert'>,
  { machine, roleCode, audit, outside, publicAddresses, now }: PublicSshCheck,
  { found, previous }: { found: Observation; previous: PreviousResult },
): PublicSshHistory {
  const { id } = machine;
  const saved = readSaved(database, id);
  if (saved?.history === 'closed_before') return saved.history;
  const answer = 'sections' in audit ? readAuditCheck(audit, 'recovery.lockdown') : null;
  const lockdown = answer?.status === 'known' ? answer.value : null;
  const isOpen = found.items.length > 0;
  // At home the rules for IPv4 are left out, so without another address nothing was looked at.
  const isNothingToSee = machine.hosting === 'home' && publicAddresses.length === 0;
  const isSeenClosed =
    !isOpen &&
    (isClosedByFirewall(audit, machine) ||
      isLikeAfterLockdown(audit) ||
      // One restart or a look at another address must not turn a machine that was never closed into one that was.
      (saved?.history === 'never_closed'
        ? isSilentWhereOpen(saved.openPlaces, { audit, outside, publicAddresses })
        : outside.answers.length > 0));
  const wasOpen = Boolean(previous && (readActual(previous).items.length > 0 || previous.differences?.length));
  if (
    // The copy of the open state outlives the mark that the undo takes away.
    (lockdown !== null && (lockdown.locked_down || lockdown.restore_goes_back_to !== null)) ||
    isSeenClosed ||
    // From a version that did not save this: it can have seen SSH closed.
    (saved === null && previous && !wasOpen && !isNothingToSee) ||
    readLockdownState(database, id)?.isLockedDown ||
    hasClosedEvent(database, id)
  ) {
    save(database, id, { history: 'closed_before', fetchedAt: now });
    return 'closed_before';
  }
  // A node closes SSH with the firewall of Proxmox, which leaves no such mark.
  const isUnmarked = lockdown !== null && !isProxmoxNode(roleCode);
  if (saved?.history === 'never_closed' || (isOpen && isUnmarked)) {
    const openPlaces = [
      ...new Set([...(saved?.openPlaces ?? []), ...found.items.flatMap(({ answeredAt = [] }) => answeredAt)]),
    ];
    save(database, id, { history: 'never_closed', openPlaces, fetchedAt: now });
    return 'never_closed';
  }
  if (isOpen) return 'unknown';
  save(database, id, { history: 'not_seen', fetchedAt: now });
  return isUnmarked ? 'not_seen' : 'unknown';
}
