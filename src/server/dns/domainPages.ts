import { asc, eq } from 'drizzle-orm';
import {
  isUsedForEmail,
  type AddressOwner,
  type DomainList,
  type DomainPage,
  type DomainRow,
  type OtherRecord,
  type PointedName,
  type ShownRecord,
} from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machine } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import { normalizeAddress } from '../machines/addressScope';
import { readSavedSetting } from '../savedSettings';
import { machineNamePurpose } from './machineNames';
import { isAddressType, wholeName, type ManagedRecord } from './planRecords';
import { readingKey, readingSchema } from './readDomains';
import { findOwners, findWantedAddress, readAddresses, type KnownAddress } from './recordAddresses';

type Domain = typeof domain.$inferSelect;

/** The nameservers and the record about the domain itself. Changing them can take the whole domain offline. */
export const readOnlyTypes: readonly string[] = ['NS', 'SOA'];

const readReading = (database: Reader) => readSavedSetting(database, readingKey, readingSchema);

export function readDomainList(database: Reader, settings: PorkbunSettings): DomainList {
  const reading = readReading(database);
  const known = readAddresses(database);
  return {
    keys: readPorkbunKeys(settings).state,
    askedAt: reading && formatMoment(new Date(reading.askedAt)),
    problem: reading?.problem ?? null,
    domains: database
      .select()
      .from(domain)
      .orderBy(asc(domain.name))
      .all()
      .map((row) => describeDomain(database, row, known)),
  };
}

function describeDomain(database: Reader, row: Domain, known: readonly KnownAddress[]): DomainRow {
  const { names, others } = row.managed ? readRecords(database, row, known) : { names: [], others: [] };
  const records = [...names.flatMap((entry) => entry.records), ...others];
  return {
    id: row.id,
    name: row.name,
    isBase: row.isBase,
    managed: row.managed,
    areNameserversOk: row.managed ? row.nameserversOk : null,
    readAt: row.lastSyncedAt && formatMoment(row.lastSyncedAt),
    problem: readReading(database)?.problems[row.name] ?? null,
    recordCount: row.managed ? records.length : null,
    findingCount:
      records.filter(({ outside, newAddress, warnings }) => outside || newAddress || warnings.length > 0).length +
      names.filter(({ warnings }) => warnings.length > 0).length,
  };
}

export function readDomainPage(database: Reader, settings: PorkbunSettings, name: string): DomainPage | null {
  const row = database.select().from(domain).where(eq(domain.name, name)).get();
  if (!row) return null;
  const known = readAddresses(database);
  return {
    ...describeDomain(database, row, known),
    hasKeys: readPorkbunKeys(settings).state === 'set',
    ...(row.managed ? readRecords(database, row, known) : { names: [], others: [] }),
  };
}

/** The bare domain comes first. */
const compareNames = (first: { name: string }, second: { name: string }) =>
  first.name.split('.').length - second.name.split('.').length || first.name.localeCompare(second.name);

function readRecords(database: Reader, { id, name: domainName }: Domain, known: readonly KnownAddress[]) {
  const rows = database.select().from(dnsRecord).where(eq(dnsRecord.domainId, id)).orderBy(asc(dnsRecord.type)).all();
  const groups = new Map<string, ManagedRecord[]>();
  for (const row of rows.filter(({ type }) => isAddressType(type))) {
    // A record that somebody added beside one of Fleet's is an entry of its own.
    const key = `${row.name} ${row.owner === 'fleet' ? (row.groupId ?? row.id) : 'external'}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const machineNames = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map((row) => [row.id, row.name ?? 'a machine without a name']),
  );
  const names = [...groups].flatMap(([key, group]): PointedName[] => {
    const [first] = group;
    if (!first) return [];
    const records = group.map((row) => describeShown(domainName, row, known));
    const { runsOnMachineId } = first;
    return [
      {
        key,
        name: wholeName(domainName, first),
        owner: first.owner,
        isMachineName: first.purpose === machineNamePurpose,
        reach: first.reach,
        runsOn:
          runsOnMachineId === null
            ? null
            : { machineId: runsOnMachineId, machineName: machineNames.get(runsOnMachineId) ?? '' },
        records,
        warnings: listNameWarnings(records),
        takeOverProblem: findTakeOverProblem(group),
      },
    ];
  });
  const others = rows
    .filter(({ type }) => !isAddressType(type))
    .map((row): OtherRecord => ({
      ...describeShown(domainName, row, known),
      isMachineName: row.purpose === machineNamePurpose,
      isReadOnly: readOnlyTypes.includes(row.type),
    }));
  return { names: names.sort(compareNames), others: others.sort(compareNames) };
}

function describeShown(domainName: string, row: ManagedRecord, known: readonly KnownAddress[]): ShownRecord {
  const { id, type, content, ttl, prio, owner, outside } = row;
  // Visitors get what is at the provider, so that is what the machines are looked up for.
  const present = outside?.state === 'changed' ? { ...row, ...outside } : row;
  const owners = findOwners(known, present).map(describeOwner);
  const wanted = outside ? null : findWantedAddress(known, row);
  return {
    id,
    type,
    name: wholeName(domainName, row),
    content,
    ttl,
    prio,
    owner,
    outside:
      outside?.state === 'changed'
        ? {
            state: 'changed',
            name: wholeName(domainName, outside),
            type: outside.type,
            content: outside.content,
            prio: outside.prio,
          }
        : outside,
    owners,
    newAddress: wanted !== null && wanted !== normalizeAddress(content) ? wanted : null,
    warnings: outside?.state === 'deleted' ? [] : listAddressWarnings(present, owners),
    isForEmail: isUsedForEmail(row),
  };
}

const describeOwner = ({ address, machineName }: KnownAddress): AddressOwner => ({
  machineId: address.machineId,
  machineName,
  scope: address.scope,
  label: address.label,
  isPrimary: address.isPrimary,
  isMissing: address.status === 'missing',
  reverseNames: address.reverseNames,
  reverseLookedUpAt: address.reverseLookedUpAt && formatMoment(address.reverseLookedUpAt),
});

function listAddressWarnings({ type }: { type: string }, owners: readonly AddressOwner[]): string[] {
  if (!isAddressType(type)) return [];
  if (owners.length === 0) {
    return [
      'No machine in Fleet has this address. It may belong to someone else now, who could run a site under your name',
    ];
  }
  return owners.every(({ isMissing }) => isMissing)
    ? [`This address was not found on ${owners.map(({ machineName }) => machineName).join(', ')} lately`]
    : [];
}

function listNameWarnings(records: readonly ShownRecord[]): string[] {
  const present = records.filter(({ outside }) => outside?.state !== 'deleted');
  const warnings: string[] = [];
  const [first, ...others] = present;
  const isElsewhere = ({ owners }: ShownRecord) =>
    !owners.some(({ machineId }) => first?.owners.some((owner) => owner.machineId === machineId));
  if (first && first.owners.length > 0 && others.some((record) => record.owners.length > 0 && isElsewhere(record))) {
    warnings.push('The records of this name point at different machines, so visitors reach one or the other');
  }
  if (first && present.every(({ type }) => type === 'AAAA')) {
    warnings.push('This name has only an IPv6 address, so some visitors cannot reach it');
  }
  return warnings;
}

/** Why Fleet cannot take over the A and AAAA records of one name. */
export function findTakeOverProblem(records: readonly ManagedRecord[]): string | null {
  const types = records.map(({ type }) => type);
  return new Set(types).size < types.length
    ? 'This name has several addresses of the same kind. Fleet points a name at one machine, so change this one at Porkbun'
    : null;
}
