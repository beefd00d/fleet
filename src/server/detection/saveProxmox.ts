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
  let guestsReadAt = before?.guestsReadAt ?? null;
  // Only a node has guests. The page says when Proxmox is on a machine with another main role.
  if (detected.guests && isProxmoxNode(readMainRoleCode(transaction, nodeId))) {
    const guestChanges = saveGuests(transaction, nodeId, detected.guests, seenAt);
    // The first time, every guest would be a change.
    if (guestsReadAt !== null) changes.push(...guestChanges);
    guestsReadAt = seenAt.getTime();
  }
  const payload: ProxmoxFacts = { ...detected.node, storage: detected.storage ?? before?.storage ?? [], guestsReadAt };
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
  // One that was replaced by a container while the node answered is in the answer twice. The container was read last.
  const guests = new Map(found.map((detected) => [detected.number, detected]));
  const replaced: Guest[] = [];
  const added: DetectedGuest[] = [];

  for (const detected of guests.values()) {
    const { unreadAddresses, ...values } = detected;
    const row = rows.find(({ number }) => number === detected.number);
    if (row && isSameGuest(row, detected)) {
      const addresses = [...values.addresses, ...findUnread(row, values, unreadAddresses)];
      transaction
        .update(guest)
        .set({ ...values, addresses, lastSeenAt: seenAt, goneAt: null })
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
      .values({ ...values, nodeId, firstSeenAt: seenAt, lastSeenAt: seenAt })
      .run();
    added.push(detected);
  }

  const missing = rows.filter(({ number }) => !guests.has(number));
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

/**
 * The addresses of before that may still be in use, because their network card could not be read in full. With another
 * name it may be another guest with the same number.
 */
const findUnread = (
  before: Guest,
  { name, addresses }: Pick<DetectedGuest, 'name' | 'addresses'>,
  unreadAddresses: DetectedGuest['unreadAddresses'],
) =>
  before.name === name
    ? before.addresses.filter(
        ({ address, family, networkInterface }) =>
          unreadAddresses.some((unread) => unread.networkInterface === networkInterface && unread.family === family) &&
          !addresses.some((present) => present.address === address),
      )
    : [];
