import { and, eq, exists, isNotNull, or } from 'drizzle-orm';
import { isProxmoxNode, type MachineKind } from '../../shared';
import type { Transaction } from '../database/connection';
import { dnsRecord, integrationLink, machine, machineAddress, snapshot } from '../database/schema';
import { findPublicOwner } from '../machines/addresses';
import { readMainRoleCode } from '../machines/mainRole';
import { proxmoxIntegration, type ProxmoxFacts } from '../machines/proxmoxFacts';
import { hasLost, saveAddresses, saveSpecs } from './applyDetection';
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
  const previous = new Map(before?.guests.map((guest) => [guest.machineId, guest]));
  let guests = before?.guests ?? [];
  // Only a node can have machines inside. The page says when Proxmox is on a machine with another main role.
  if (detected.guests && isProxmoxNode(readMainRoleCode(transaction, node.id))) {
    const { found, isComplete } = detected.guests;
    // Empty when the list has gaps, because then none is known to be free.
    const present = isComplete ? new Set(found.map((guest) => externalIdOf(node, guest))) : null;
    const machines = found.map((guest) => findGuest(transaction, { node, guest, present }, seenAt));
    const missing = guests.filter(({ machineId }) => !machines.some(({ id }) => id === machineId));
    if (isComplete) {
      changes.push(
        ...missing.filter(({ isGone }) => !isGone).map((guest) => `No longer on the node: ${describeName(guest)}`),
      );
      // First, so that another guest can have an address of theirs.
      missing.forEach(({ machineId }) => loseAddresses(transaction, machineId));
    }
    const saved = found.map((guest, index) => {
      const target = machines[index];
      if (!target) throw new Error('A guest has no machine');
      const old = previous.get(target.id);
      if (before && (!old || old.isGone)) changes.push(`New on the node: ${describeName(guest)}`);
      if (isOnlyShown(target)) {
        problems.push(...saveGuest(transaction, { node, target, guest, nameBefore: old?.name ?? null }, seenAt));
      }
      const { id, kind, name, state, isTemplate, bridges } = guest;
      return { machineId: target.id, id, kind, name, state, isTemplate, bridges, isGone: false };
    });
    guests = [...saved, ...missing.map((guest) => ({ ...guest, isGone: guest.isGone || isComplete }))];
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

/** Not one that the owner has added as a machine. That one is asked itself, and the node only names it. */
const isOnlyShown = ({ lifecycle, parentId }: Machine) => lifecycle === 'unassigned' && parentId !== null;

/** Proxmox gives the number of a deleted guest to a new one. The kind is part of it, because a machine keeps its kind. */
const externalIdOf = (node: Machine, { kind, id }: Pick<DetectedGuest, 'kind' | 'id'>) => `${node.id}/${kind}/${id}`;

interface GuestToFind {
  node: Machine;
  guest: DetectedGuest;
  /** The external ids of all guests of the node, or null when that is not known. */
  present: Set<string> | null;
}

/** Finds the machine of a guest, or adds one. */
function findGuest(transaction: Transaction, { node, guest, present }: GuestToFind, seenAt: Date): Machine {
  const link = { integration: proxmoxIntegration, externalId: externalIdOf(node, guest) };
  const isThisLink = and(
    eq(integrationLink.integration, link.integration),
    eq(integrationLink.externalId, link.externalId),
  );
  const linked = transaction
    .select({ machine })
    .from(integrationLink)
    .innerJoin(machine, eq(integrationLink.machineId, machine.id))
    .where(isThisLink)
    .get()?.machine;
  const target =
    (linked && isStillThisGuest(transaction, linked, guest) ? linked : undefined) ??
    findAddedMachine(transaction, { node, guest, present }) ??
    transaction
      .insert(machine)
      .values({ kind: guest.kind, parentId: node.id, hosting: node.hosting, lifecycle: 'unassigned' })
      .returning()
      .get();
  // A machine that the owner has added can have the link of a guest that was restored under another number.
  transaction
    .delete(integrationLink)
    .where(
      and(
        eq(integrationLink.integration, link.integration),
        or(eq(integrationLink.externalId, link.externalId), eq(integrationLink.machineId, target.id)),
      ),
    )
    .run();
  transaction
    .insert(integrationLink)
    .values({ ...link, machineId: target.id, matchMethod: 'auto', lastSeenAt: seenAt })
    .run();
  return target;
}

/** False when another guest has got the number of one that the owner had added as a machine. */
function isStillThisGuest(transaction: Transaction, linked: Machine, { addresses }: DetectedGuest): boolean {
  const publicAddresses = addresses.found.filter(({ scope }) => scope === 'public');
  if (isOnlyShown(linked) || publicAddresses.length === 0) return true;
  return publicAddresses.some(({ address }) => findPublicOwner(transaction, address)?.machineId === linked.id);
}

const guestKinds: readonly MachineKind[] = ['vps', 'vm', 'lxc'];

/** A machine that the owner has added with a public address of the guest, and that is no other guest now. */
function findAddedMachine(transaction: Transaction, { node, guest, present }: GuestToFind): Machine | undefined {
  for (const { address, scope } of guest.addresses.found) {
    const owner = scope === 'public' ? findPublicOwner(transaction, address) : undefined;
    const added = transaction
      .select({ machine, externalId: integrationLink.externalId })
      .from(machine)
      .leftJoin(
        integrationLink,
        and(eq(integrationLink.machineId, machine.id), eq(integrationLink.integration, proxmoxIntegration)),
      )
      .where(eq(machine.id, owner?.machineId ?? ''))
      .get();
    if (!added || isOnlyShown(added.machine) || !guestKinds.includes(added.machine.kind)) continue;
    const { externalId } = added;
    const isFree = externalId === null || (externalId.startsWith(`${node.id}/`) && present?.has(externalId) === false);
    if (isFree || externalId === externalIdOf(node, guest)) return added.machine;
  }
  return undefined;
}

const loseAddresses = (transaction: Transaction, machineId: string) =>
  transaction
    .update(machineAddress)
    .set({ status: 'missing' })
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        isNotNull(machineAddress.lastSeenAt),
        // One that the owner has added answers for its own addresses.
        exists(
          transaction
            .select({ id: machine.id })
            .from(machine)
            .where(and(eq(machine.id, machineId), eq(machine.lifecycle, 'unassigned'), isNotNull(machine.parentId))),
        ),
      ),
    )
    .run();

interface GuestToSave {
  node: Machine;
  target: Machine;
  guest: DetectedGuest;
  /** Its name in Proxmox the last time. */
  nameBefore: string | null;
}

function saveGuest(transaction: Transaction, { node, target, guest, nameBefore }: GuestToSave, seenAt: Date) {
  // Another text is from the owner, who can edit this field.
  if (target.providerLabel === nameBefore && target.providerLabel !== guest.name) {
    transaction.update(machine).set({ providerLabel: guest.name }).where(eq(machine.id, target.id)).run();
  }
  saveSpecs(transaction, target, guest.specs, seenAt);
  const problems: string[] = [];
  const { completeFamilies } = guest.addresses;
  const found = guest.addresses.found.filter((address) => {
    const problem = claimAddress(transaction, { node, guest: target, address, seenAt });
    if (problem) problems.push(`${problem}, and is set for ${describeName(guest)} too`);
    return !problem;
  });
  // Its settings name an address also while it is off, so an address that is not here any more was taken away.
  saveAddresses(transaction, target, { found, completeFamilies, isProviderDataUnread: false }, seenAt);
  return problems;
}

/**
 * Makes sure that a public address can go to the guest. The owner may have entered it on the node, because the provider
 * lists it there. An address of any other machine stays: a copy of a guest has the address of the original.
 */
function claimAddress(
  transaction: Transaction,
  { node, guest, address, seenAt }: { node: Machine; guest: Machine; address: DetectedAddress; seenAt: Date },
): string | null {
  const owner = address.scope === 'public' ? findPublicOwner(transaction, address.address) : undefined;
  // `saveAddresses` takes it from a machine that has not shown it for days.
  if (!owner || owner.machineId === guest.id || hasLost(owner, seenAt)) return null;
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
