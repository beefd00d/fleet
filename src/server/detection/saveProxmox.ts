import { asc, eq, inArray } from 'drizzle-orm';
import { isProxmoxNode } from '../../shared';
import type { Transaction } from '../database/connection';
import { guest, snapshot } from '../database/schema';
import { readMainRoleCode } from '../machines/mainRole';
import { guestTitle, proxmoxIntegration, readProxmoxPayload, type ProxmoxFacts } from '../machines/proxmoxFacts';
import type { DetectedGuest, DetectedProxmox } from './describeAudit';

type Guest = typeof guest.$inferSelect;

/** How long the page of a node still lists a guest that is gone. */
const goneGuestMilliseconds = 7 * 86_400_000;

/** Saves the version, the storage and the guests of a Proxmox node. Gives what is different from the last time. */
export function saveProxmox(transaction: Transaction, nodeId: string, detected: DetectedProxmox, seenAt: Date) {
  const changes: string[] = [];
  const before = readProxmoxPayload(transaction, nodeId)?.payload;
  if (before && before.version !== detected.node.version) {
    changes.push(`Proxmox VE: ${before.version} → ${detected.node.version}`);
  }
  // Only a node has guests. The page says when Proxmox is on a machine with another main role.
  if (detected.guests && isProxmoxNode(readMainRoleCode(transaction, nodeId))) {
    changes.push(...saveGuests(transaction, nodeId, detected.guests, seenAt));
  }
  const payload: ProxmoxFacts = { ...detected.node, storage: detected.storage ?? before?.storage ?? [] };
  transaction
    .insert(snapshot)
    .values({ machineId: nodeId, integration: proxmoxIntegration, payload: { ...payload }, fetchedAt: seenAt })
    .onConflictDoUpdate({
      target: [snapshot.machineId, snapshot.integration],
      set: { payload: { ...payload }, fetchedAt: seenAt },
    })
    .run();
  return changes;
}

function saveGuests(
  transaction: Transaction,
  nodeId: string,
  { found, isComplete }: NonNullable<DetectedProxmox['guests']>,
  seenAt: Date,
): string[] {
  const rows = transaction.select().from(guest).where(eq(guest.nodeId, nodeId)).orderBy(asc(guest.number)).all();
  const numbers = new Set(found.map(({ number }) => number));
  const replaced: Guest[] = [];
  const added: DetectedGuest[] = [];

  for (const detected of found) {
    const row = rows.find(({ number }) => number === detected.number);
    if (row && isSameGuest(row, detected)) {
      const addresses = keepUnread(row, detected);
      transaction
        .update(guest)
        .set({ ...valuesOf(detected), addresses, lastSeenAt: seenAt, goneAt: null })
        .where(eq(guest.id, row.id))
        .run();
      if (row.goneAt) added.push(detected);
      continue;
    }
    if (row) {
      transaction.delete(guest).where(eq(guest.id, row.id)).run();
      if (!row.goneAt) replaced.push(row);
    }
    transaction
      .insert(guest)
      .values({ ...valuesOf(detected), nodeId, firstSeenAt: seenAt, lastSeenAt: seenAt })
      .run();
    added.push(detected);
  }

  const missing = rows.filter(({ number }) => !numbers.has(number));
  // Without the full list, one that is not in it may still be there.
  const gone = isComplete ? missing.filter(({ goneAt }) => goneAt === null) : [];
  setGone(transaction, gone, seenAt);
  const isOld = ({ goneAt }: Guest) => goneAt !== null && seenAt.getTime() - goneAt.getTime() > goneGuestMilliseconds;
  transaction
    .delete(guest)
    .where(
      inArray(
        guest.id,
        missing.filter(isOld).map(({ id }) => id),
      ),
    )
    .run();

  // The first time, every guest would be a change.
  if (rows.length === 0) return [];
  return [
    ...[...replaced, ...gone].map((row) => `No longer on the node: ${guestTitle(row)}`),
    ...added.map((detected) => `New on the node: ${guestTitle(detected)}`),
  ];
}

const setGone = (transaction: Transaction, rows: Guest[], goneAt: Date) =>
  transaction
    .update(guest)
    .set({ goneAt })
    .where(
      inArray(
        guest.id,
        rows.map(({ id }) => id),
      ),
    )
    .run();

/** False when a new guest has got the number of an old one. A name can change, but not while the guest is gone. */
const isSameGuest = ({ kind, name, goneAt }: Guest, detected: DetectedGuest) =>
  kind === detected.kind && (goneAt === null || name === detected.name);

const valuesOf = ({ completeFamilies: _, ...values }: DetectedGuest) => values;

/** Of a family that could not be read in full, an address that is not in the answer may still be in use. */
const keepUnread = ({ addresses: before }: Guest, { addresses, completeFamilies }: DetectedGuest) => [
  ...addresses,
  ...before.filter(
    ({ address, family }) =>
      !completeFamilies.includes(family) && !addresses.some((present) => present.address === address),
  ),
];
