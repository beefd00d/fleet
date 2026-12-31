import { eq, sql } from 'drizzle-orm';
import type { AddressFamily } from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress } from '../database/schema';
import type { DnsRecordValues } from '../integrations/dnsProvider';
import { normalizeAddress } from '../machines/addressScope';
import { isAddressType, type ManagedRecord } from './planRecords';
import { noLink, type RecordLink } from './savedRecord';

export const readAddresses = (database: Reader) =>
  database
    .select({
      address: machineAddress,
      machineName: sql<string>`coalesce(${machine.name}, ${machine.providerLabel}, 'a machine without a name')`,
    })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .orderBy(machine.name)
    .all();
export type KnownAddress = ReturnType<typeof readAddresses>[number];

export const familyOfType = (type: string): AddressFamily => (type === 'AAAA' ? 'ipv6' : 'ipv4');

export const findOwners = (known: readonly KnownAddress[], { type, content }: DnsRecordValues) =>
  isAddressType(type) ? known.filter(({ address }) => address.address === normalizeAddress(content)) : [];

/** The address that a record of a machine must have by now, or null when the machine has none that fits. */
export function findWantedAddress(known: readonly KnownAddress[], record: ManagedRecord): string | null {
  const { machineId, addressMode, machineAddressId, reach, type } = record;
  if (machineId === null || !isAddressType(type)) return null;
  const scope = reach === 'tailnet' ? 'tailnet' : 'public';
  const found = known.find(({ address }) =>
    addressMode === 'specific'
      ? address.id === machineAddressId
      : address.machineId === machineId &&
        address.isPrimary &&
        address.scope === scope &&
        address.family === familyOfType(type),
  );
  return found?.address.status === 'active' ? found.address.address : null;
}

/**
 * Ties the records of one name to the machine that has their addresses. Without a machine when they belong to more than one,
 * or to none, or when the address can be in several networks.
 */
export function linkToMachine(
  known: readonly KnownAddress[],
  records: readonly DnsRecordValues[],
  groupId: string | null,
): RecordLink[] {
  const owners = records.map((record) => findOwners(known, record).map(({ address }) => address));
  const [first] = owners.flat();
  const isTied =
    first !== undefined &&
    (first.scope === 'public' || first.scope === 'tailnet') &&
    owners.every((found) =>
      found.some(({ machineId, scope }) => machineId === first.machineId && scope === first.scope),
    );
  return owners.map((found) => {
    const address = found.find(({ machineId }) => machineId === first?.machineId);
    if (!isTied || !address) return { ...noLink, groupId };
    return {
      ...noLink,
      groupId,
      machineId: address.machineId,
      addressMode: address.isPrimary ? 'primary' : 'specific',
      machineAddressId: address.isPrimary ? null : address.id,
      reach: address.scope === 'tailnet' ? 'tailnet' : 'internet',
    };
  });
}
