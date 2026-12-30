import { and, eq } from 'drizzle-orm';
import type { Transaction } from '../database/connection';
import { dnsRecord, integrationLink, machine, machineAddress, snapshot } from '../database/schema';
import { findPublicOwner } from '../machines/addresses';
import { proxmoxIntegration, type ProxmoxFacts } from '../machines/proxmoxFacts';
import { saveAddresses, saveSpecs } from './applyDetection';
import type { DetectedAddress, DetectedGuest, DetectedProxmox } from './describeAudit';

type Machine = typeof machine.$inferSelect;

/**
 * Saves the version, the storage and the guests of a Proxmox node. A guest becomes a machine of its own that Fleet only
 * shows. One that is gone from the node stays, because the owner may have written something on its page.
 */
export function saveProxmox(transaction: Transaction, node: Machine, detected: DetectedProxmox, seenAt: Date) {
  const changes: string[] = [];
  const problems: string[] = [];
  const before = readFacts(transaction, node.id);
  if (before && before.version !== detected.node.version) {
    changes.push(`Proxmox VE: ${before.version} → ${detected.node.version}`);
  }
  let guests = before?.guests ?? [];
  if (detected.guests) {
    const { found, isComplete } = detected.guests;
    const saved = found.map((guest) => {
      const outcome = saveGuest(transaction, node, guest, seenAt);
      problems.push(...outcome.problems);
      if (outcome.isNew && before) changes.push(`New on the node: ${describeName(guest)}`);
      const { id, kind, name, state, isTemplate, bridges } = guest;
      return { machineId: outcome.machineId, id, kind, name, state, isTemplate, bridges };
    });
    const present = new Set(saved.map(({ machineId }) => machineId));
    const missing = guests.filter(({ machineId }) => !present.has(machineId));
    if (isComplete) changes.push(...missing.map((guest) => `No longer on the node: ${describeName(guest)}`));
    guests = isComplete ? saved : [...saved, ...missing];
  }
  const payload: ProxmoxFacts = {
    ...detected.node,
    storage: detected.storage ?? before?.storage ?? [],
    guests,
  };
  transaction
    .insert(snapshot)
    .values({ machineId: node.id, integration: proxmoxIntegration, payload: { ...payload }, fetchedAt: seenAt })
    .onConflictDoUpdate({
      target: [snapshot.machineId, snapshot.integration],
      set: { payload: { ...payload }, fetchedAt: seenAt },
    })
    .run();
  return { changes, problems };
}

const describeName = ({ id, kind, name }: Pick<DetectedGuest, 'id' | 'kind' | 'name'>) =>
  `${kind === 'vm' ? 'VM' : 'container'} ${id}${name ? ` (${name})` : ''}`;

function saveGuest(transaction: Transaction, node: Machine, guest: DetectedGuest, seenAt: Date) {
  // Proxmox gives the number of a deleted guest to a new one. The kind is part of it, because a machine keeps its kind.
  const link = { integration: proxmoxIntegration, externalId: `${node.id}/${guest.kind}/${guest.id}` };
  const known = transaction
    .select({ machine })
    .from(integrationLink)
    .innerJoin(machine, eq(integrationLink.machineId, machine.id))
    .where(and(eq(integrationLink.integration, link.integration), eq(integrationLink.externalId, link.externalId)))
    .get()?.machine;
  const target =
    known ??
    transaction
      .insert(machine)
      .values({ kind: guest.kind, parentId: node.id, hosting: node.hosting, lifecycle: 'unassigned' })
      .returning()
      .get();
  transaction
    .insert(integrationLink)
    .values({ ...link, machineId: target.id, matchMethod: 'auto', lastSeenAt: seenAt })
    .onConflictDoUpdate({
      target: [integrationLink.integration, integrationLink.externalId],
      set: { lastSeenAt: seenAt },
    })
    .run();
  if (target.providerLabel !== guest.name) {
    transaction.update(machine).set({ providerLabel: guest.name }).where(eq(machine.id, target.id)).run();
  }
  saveSpecs(transaction, target, guest.specs, seenAt);
  const problems: string[] = [];
  const found = guest.addresses.filter((address) => {
    const problem = claimAddress(transaction, { node, guest: target, address });
    if (problem) problems.push(`${problem}, and is set for ${describeName(guest)} too`);
    return !problem;
  });
  // Its settings name an address also while it is off, so an address that is not here any more was taken away.
  saveAddresses(transaction, target, { found, isComplete: true, isProviderDataUnread: false }, seenAt);
  return { machineId: target.id, isNew: !known, problems };
}

/**
 * Makes sure that a public address can go to the guest. The owner may have entered it on the node, because the provider
 * lists it there. An address of any other machine stays: a copy of a guest has the address of the original.
 */
function claimAddress(
  transaction: Transaction,
  { node, guest, address }: { node: Machine; guest: Machine; address: DetectedAddress },
): string | null {
  const owner = address.scope === 'public' ? findPublicOwner(transaction, address.address) : undefined;
  if (!owner || owner.machineId === guest.id) return null;
  const problem = `${address.address} belongs to ${owner.name ?? 'another machine'}`;
  const isInDns = transaction
    .select({ id: dnsRecord.id })
    .from(dnsRecord)
    .where(eq(dnsRecord.machineAddressId, owner.addressId))
    .get();
  if (owner.machineId !== node.id || owner.lastSeenAt !== null || isInDns) return problem;
  transaction.delete(machineAddress).where(eq(machineAddress.id, owner.addressId)).run();
  return null;
}

const readFacts = (transaction: Transaction, nodeId: string) =>
  transaction
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, nodeId), eq(snapshot.integration, proxmoxIntegration)))
    .get()?.payload as ProxmoxFacts | undefined;
