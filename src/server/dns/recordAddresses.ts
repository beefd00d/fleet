import { and, eq, sql } from 'drizzle-orm';
import type { AddressFamily } from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machine, machineAddress } from '../database/schema';
import type { DnsRecordValues } from '../integrations/dnsProvider';
import { normalizeAddress } from '../machines/addressScope';
import { isAddressType, wholeName } from './planRecords';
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

export interface NamesOfMachine {
  /** By address: the names that point at it. */
  byAddress: Map<string, string[]>;
  /** The names of services that run here, and that visitors reach through another machine. */
  behindOthers: string[];
}

/** From the last reading of the managed domains. */
export function listNamesOfMachine(database: Reader, machineId: string, addresses: readonly string[]): NamesOfMachine {
  const byAddress = new Map<string, string[]>();
  const behindOthers = new Set<string>();
  const rows = database
    .select({ record: dnsRecord, domainName: domain.name })
    .from(dnsRecord)
    .innerJoin(domain, and(eq(dnsRecord.domainId, domain.id), eq(domain.managed, true)))
    .orderBy(domain.name, dnsRecord.name)
    .all();
  for (const { record, domainName } of rows) {
    if (record.outside?.state === 'deleted') continue;
    const present = record.outside ?? record;
    const name = wholeName(domainName, present);
    if (record.runsOnMachineId === machineId) behindOthers.add(name);
    const address = isAddressType(present.type) ? normalizeAddress(present.content) : null;
    if (address !== null && addresses.includes(address)) {
      byAddress.set(address, [...new Set([...(byAddress.get(address) ?? []), name])]);
    }
  }
  return { byAddress, behindOthers: [...behindOthers] };
}

/** The address that a record of a machine must have by now, or null when the machine has none that fits. */
export function findWantedAddress(
  known: readonly KnownAddress[],
  record: RecordLink & Pick<DnsRecordValues, 'type'>,
): string | null {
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
