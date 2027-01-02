import { and, eq, like, or } from 'drizzle-orm';
import { z } from 'zod';
import { isProxmoxNode, readAuditCheck, type Audit } from '../../shared';
import { readActual } from '../checks/compare';
import type { Database, Reader } from '../database/connection';
import { checkResult, event, snapshot } from '../database/schema';
import { publicSshClosed, readLockdownState } from './lockdownState';

/**
 * Whether public SSH of a machine was ever closed. Only with `never_closed` an open port is an unfinished setup. With the other two it can be
 * a break-in, so `unknown` is never treated as `never_closed`.
 */
export type PublicSshHistory = 'closed_before' | 'never_closed' | 'unknown';

/** The row of `snapshot` that keeps it. Once it says that SSH was closed, nothing on the machine can change that. */
const historyKey = 'public_ssh_history';
const historySchema = z.object({ wasClosed: z.boolean() });
/** How the event began, before this row existed, when the finding about public SSH ended. */
const closedAgainMessage = 'As expected again, Public SSH is closed%';

export function readPublicSshHistory(database: Reader, machineId: string): PublicSshHistory {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, historyKey)))
    .get();
  const history = historySchema.safeParse(row?.payload).data;
  if (!history) return 'unknown';
  return history.wasClosed ? 'closed_before' : 'never_closed';
}

export function savePublicSshHistory(
  database: Pick<Database, 'insert'>,
  machineId: string,
  history: Exclude<PublicSshHistory, 'unknown'>,
  fetchedAt: Date,
) {
  const values = { payload: { wasClosed: history === 'closed_before' }, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: historyKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** The last check looked at everything and found nothing open. One that the owner accepted has the same status. */
function wasFoundClosed(database: Reader, machineId: string): boolean {
  const row = database
    .select()
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, 'ssh_public_ports')))
    .get();
  return Boolean(row && (row.status === 'ok' || row.lastKnownStatus === 'ok') && readActual(row).items.length === 0);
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

/** From everything that Fleet has saved, and from what the machine says now. */
export function judgePublicSshHistory(
  database: Reader,
  machineId: string,
  { audit, roleCode }: { audit: Audit | { problem: string }; roleCode: string | null },
): PublicSshHistory {
  const saved = readPublicSshHistory(database, machineId);
  if (saved === 'closed_before') return saved;
  const answer = 'sections' in audit ? readAuditCheck(audit, 'recovery.lockdown') : null;
  const lockdown = answer?.status === 'known' ? answer.value : null;
  // The copy of the open state outlives the mark that the undo takes away.
  const isMarked = lockdown !== null && (lockdown.locked_down || lockdown.restore_goes_back_to !== null);
  if (
    isMarked ||
    readLockdownState(database, machineId)?.isLockedDown ||
    wasFoundClosed(database, machineId) ||
    hasClosedEvent(database, machineId)
  ) {
    return 'closed_before';
  }
  // A node closes SSH with the firewall of Proxmox, which leaves no such mark.
  if (lockdown === null || isProxmoxNode(roleCode)) return saved;
  return 'never_closed';
}
