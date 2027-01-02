import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { findSetupExclusion, isTrueNas, type AddedAddress, type ChangeResult, type HostingKind } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsRecord, domain, machine, machineAddress } from '../database/schema';
import { recordEvent } from '../events/events';
import { hasJobAhead } from '../jobs/runningJobs';
import { describeAddress, scopeAt } from './addressScope';
import { readMainRoleCode } from './mainRole';

type Address = typeof machineAddress.$inferSelect;

/** The machine that has a public address now. No two can have the same one. */
export const findPublicOwner = (database: Reader, address: string) =>
  database
    .select({
      machineId: machine.id,
      name: machine.name,
      addressId: machineAddress.id,
      lastSeenAt: machineAddress.lastSeenAt,
    })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(
      and(eq(machineAddress.address, address), eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active')),
    )
    .get();

/** Why an address cannot be added to any machine. */
export function findAddressProblem(
  database: Reader,
  text: string,
  { mustBePublic }: { mustBePublic: boolean },
): string | null {
  const { address, scope } = describeAddress(text);
  if (scope === null) return `${address} cannot be a machine's address`;
  if (scope !== 'public') {
    return mustBePublic ? `${address} is a private address. Enter the public address that the provider shows` : null;
  }
  const other = findPublicOwner(database, address);
  return other ? `${address} already belongs to ${other.name ?? 'a machine without a name'}` : null;
}

/** The other machines that have a private address now. That is allowed, because other networks use the same ranges. */
export const listPrivateOwners = (database: Reader, text: string, machineId: string | null): string[] =>
  database
    .select({ name: sql<string | null>`coalesce(${machine.name}, ${machine.providerLabel})` })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(
      and(
        eq(machineAddress.address, describeAddress(text).address),
        inArray(machineAddress.scope, ['private', 'lan']),
        eq(machineAddress.status, 'active'),
        machineId === null ? undefined : ne(machine.id, machineId),
      ),
    )
    .orderBy(asc(machine.name))
    .all()
    .map(({ name }) => name ?? 'a machine without a name');

interface NewAddress {
  machineId: string;
  address: string;
  label: string | null;
}

interface NewAddressAt extends NewAddress {
  hosting: HostingKind;
}

/** The first address of its family and scope is the primary one. Check it with `findAddressProblem` first. */
export function addAddressTo(
  transaction: Transaction,
  { machineId, address: text, label, hosting }: NewAddressAt,
): AddedAddress {
  const { address, family, scope: writtenScope } = describeAddress(text);
  if (writtenScope === null) throw new Error('An address without a scope was not refused');
  const scope = scopeAt(writtenScope, hosting);
  const primary = findPrimary(transaction, { machineId, family, scope });
  const isReplaced = primary?.status === 'missing';
  if (isReplaced) {
    transaction.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.id, primary.id)).run();
  }
  // One that was no longer on the machine is on the list already. It starts again as if it was never seen there.
  const entered = {
    scope,
    isPrimary: !primary || isReplaced,
    source: 'entered',
    status: 'active',
    firstSeenAt: new Date(),
    lastSeenAt: null,
    interface: null,
    prefix: null,
    evidence: null,
  } as const;
  return transaction
    .insert(machineAddress)
    .values({ machineId, address, family, label, ...entered })
    .onConflictDoUpdate({
      target: [machineAddress.machineId, machineAddress.address],
      set: { ...entered, ...(label !== null && { label }) },
    })
    .returning({ addressId: machineAddress.id, scope: machineAddress.scope, family: machineAddress.family })
    .get();
}

const findPrimary = (database: Reader, { machineId, family, scope }: Pick<Address, 'machineId' | 'family' | 'scope'>) =>
  database
    .select()
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.family, family),
        eq(machineAddress.scope, scope),
        eq(machineAddress.isPrimary, true),
      ),
    )
    .get();

const findOldestActive = (database: Reader, { machineId, family, scope }: Address) =>
  database
    .select()
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.family, family),
        eq(machineAddress.scope, scope),
        eq(machineAddress.status, 'active'),
      ),
    )
    .orderBy(asc(machineAddress.firstSeenAt))
    .get();

/** What a lookup said about the address of a machine, kept for reference only. */
export type DetectedLocation = Pick<typeof machine.$inferSelect, 'detectedLocation' | 'detectedLocationSource'>;
export const nothingDetected: DetectedLocation = { detectedLocation: null, detectedLocationSource: null };

/** Whether the machine is an order, whose first address is not known yet. */
export const isWaitingForAddress = (database: Reader, machineId: string): boolean =>
  database.select({ lifecycle: machine.lifecycle }).from(machine).where(eq(machine.id, machineId)).get()?.lifecycle ===
  'awaiting_ip';

/** Adds an address that the owner typed. An order that waited for its public address is then a draft. */
export function addAddress(
  database: Database,
  input: NewAddress,
  { actor, detectedLocation, detectedLocationSource }: { actor: string } & DetectedLocation,
): ChangeResult<AddedAddress> {
  return database.transaction(
    (transaction): ChangeResult<AddedAddress> => {
      const target = transaction.select().from(machine).where(eq(machine.id, input.machineId)).get();
      if (!target) return { ok: false, problem: 'This machine no longer exists' };
      const isWaiting = target.lifecycle === 'awaiting_ip';
      const { address } = describeAddress(input.address);
      const isKnown = transaction
        .select({ id: machineAddress.id })
        .from(machineAddress)
        .where(
          and(
            eq(machineAddress.machineId, target.id),
            eq(machineAddress.address, address),
            eq(machineAddress.status, 'active'),
          ),
        )
        .get();
      if (isKnown) return { ok: false, problem: `${address} is already on the list` };
      const problem = findAddressProblem(transaction, address, { mustBePublic: isWaiting });
      if (problem) return { ok: false, problem };

      const added = addAddressTo(transaction, { ...input, address, hosting: target.hosting });
      if (isWaiting) {
        const hasNothingToSetUp = findSetupExclusion(target.kind, readMainRoleCode(transaction, target.id)) !== null;
        transaction
          .update(machine)
          .set({ lifecycle: hasNothingToSetUp ? 'active' : 'draft', detectedLocation, detectedLocationSource })
          .where(eq(machine.id, target.id))
          .run();
      }
      recordEvent(transaction, {
        machineId: target.id,
        type: 'address_added',
        message: `Added the address ${address}`,
        actor,
      });
      return { ok: true, ...added };
    },
    { behavior: 'immediate' },
  );
}

type AddressChange = { type: 'address_changed' | 'address_removed'; message: string } | { problem: string };

function changeAddress(
  database: Database,
  addressId: string,
  actor: string,
  change: (transaction: Transaction, address: Address) => AddressChange,
): ChangeResult {
  return database.transaction(
    (transaction) => {
      const address = transaction.select().from(machineAddress).where(eq(machineAddress.id, addressId)).get();
      if (!address) return { ok: false, problem: 'This address is no longer on the list' };
      const outcome = change(transaction, address);
      if ('problem' in outcome) return { ok: false, problem: outcome.problem };
      recordEvent(transaction, { machineId: address.machineId, ...outcome, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

export const labelAddress = (database: Database, addressId: string, label: string | null, actor: string) =>
  changeAddress(database, addressId, actor, (transaction, { address, label: before }) => {
    transaction.update(machineAddress).set({ label }).where(eq(machineAddress.id, addressId)).run();
    return { type: 'address_changed', message: `Label of ${address}: ${before ?? 'empty'} → ${label ?? 'empty'}` };
  });

export const makeAddressPrimary = (database: Database, addressId: string, actor: string) =>
  changeAddress(database, addressId, actor, (transaction, address) => {
    if (address.status === 'missing') {
      return { problem: `${address.address} is no longer on the machine` };
    }
    const before = findPrimary(transaction, address);
    // One after the other, because the database allows only one primary address at any moment.
    if (before) {
      transaction.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.id, before.id)).run();
    }
    transaction.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.id, address.id)).run();
    return {
      type: 'address_changed',
      message: `Primary address: ${before?.address ?? 'none'} → ${address.address}`,
    };
  });

/** Only an address that the owner typed. A detected one would come back. */
export const removeAddress = (database: Database, addressId: string, actor: string) =>
  changeAddress(database, addressId, actor, (transaction, address) => {
    if (address.source !== 'entered') {
      return { problem: `${address.address} was found on the machine, so it cannot be removed here` };
    }
    // The setup of a TrueNAS system goes there to take back its keys.
    if (isTrueNas(readMainRoleCode(transaction, address.machineId)) && hasJobAhead(transaction, address.machineId)) {
      return { problem: 'A job for this machine is waiting or running. Wait until it has finished, or cancel it' };
    }
    const usedBy = transaction
      .select({ name: dnsRecord.name, domainName: domain.name })
      .from(dnsRecord)
      .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
      .where(eq(dnsRecord.machineAddressId, addressId))
      .all()
      .map(({ name, domainName }) => [name, domainName].filter(Boolean).join('.'));
    if (usedBy.length > 0) {
      const names = [...new Set(usedBy)].join(', ');
      return { problem: `${address.address} is used in DNS by ${names}. Point that at another address first` };
    }
    transaction.delete(machineAddress).where(eq(machineAddress.id, addressId)).run();
    const message = `Removed the address ${address.address}`;
    const next = address.isPrimary ? findOldestActive(transaction, address) : undefined;
    if (!next) return { type: 'address_removed', message };
    transaction.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.id, next.id)).run();
    return { type: 'address_removed', message: `${message}. ${next.address} is now the primary address` };
  });
