import { and, eq, like, or } from 'drizzle-orm';
import { z } from 'zod';
import { isProxmoxNode, readAuditCheck } from '../../shared';
import { readActual } from '../checks/compare';
import type { Observation, Subject } from '../checks/observation';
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
const historySchema = z.object({ history: z.enum(['closed_before', 'never_closed', 'not_seen']) });
type SavedHistory = z.infer<typeof historySchema>['history'];
/** How the event began, before this row existed, when the finding about public SSH ended. */
const closedAgainMessage = 'As expected again, Public SSH is closed%';

function readSaved(database: Reader, machineId: string): SavedHistory | null {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, historyKey)))
    .get();
  return historySchema.safeParse(row?.payload).data?.history ?? null;
}

export function readPublicSshHistory(database: Reader, machineId: string): PublicSshHistory {
  return readSaved(database, machineId) ?? 'unknown';
}

function save(database: Pick<Database, 'insert'>, machineId: string, history: SavedHistory, fetchedAt: Date) {
  const values = { payload: { history }, fetchedAt };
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
          and(eq(event.type, 'check_changed'), like(event.message, closedAgainMessage)),
        ),
      ),
    )
    .limit(1)
    .get() !== undefined;

interface PublicSshCheck {
  machine: Pick<Subject['machine'], 'id' | 'hosting'>;
  roleCode: string | null;
  audit: Subject['audit'];
  outside: Subject['outside'];
  isOnlyFromOutside?: Subject['isOnlyFromOutside'];
  publicAddresses: Subject['publicAddresses'];
  now: Date;
}

/**
 * Judges it again from a new check of `ssh_public_ports`, and saves it. `previous` is the result before this one. Only a check that saw SSH
 * open can say that it was never closed, and only when none before it saw it closed.
 */
export function updatePublicSshHistory(
  database: Reader & Pick<Database, 'insert'>,
  { machine, roleCode, audit, outside, isOnlyFromOutside, publicAddresses, now }: PublicSshCheck,
  { found, previous }: { found: Observation; previous: typeof checkResult.$inferSelect | undefined },
): PublicSshHistory {
  const { id } = machine;
  const saved = readSaved(database, id);
  if (saved === 'closed_before') return saved;
  const answer = 'sections' in audit ? readAuditCheck(audit, 'recovery.lockdown') : null;
  const lockdown = answer?.status === 'known' ? answer.value : null;
  const isOpen = found.items.length > 0;
  // At home the rules for IPv4 are left out, so without another address nothing was looked at.
  const isNothingToSee = machine.hosting === 'home' && publicAddresses.length === 0;
  const isFirewallRead = found.problem === null && !isOnlyFromOutside;
  const isSeenClosed = !isOpen && !isNothingToSee && (isFirewallRead || outside.answers.length > 0);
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
    save(database, id, 'closed_before', now);
    return 'closed_before';
  }
  if (saved === 'never_closed') return saved;
  // A node closes SSH with the firewall of Proxmox, which leaves no such mark.
  const isUnmarked = lockdown !== null && !isProxmoxNode(roleCode);
  if (isOpen && isUnmarked) {
    save(database, id, 'never_closed', now);
    return 'never_closed';
  }
  if (isOpen) return 'unknown';
  save(database, id, 'not_seen', now);
  return isUnmarked ? 'not_seen' : 'unknown';
}
