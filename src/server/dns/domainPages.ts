import { asc, eq, isNull } from 'drizzle-orm';
import {
  isUsedForEmail,
  type AddressOwner,
  type DomainList,
  type DomainPage,
  type DomainRow,
  type NameFinding,
  type OtherRecord,
  type PointedName,
  type RecordFinding,
  type ShownRecord,
} from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, guest, machine } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import { describeAddress, normalizeAddress } from '../machines/addressScope';
import { readSavedSetting } from '../savedSettings';
import { findLastMove, readHistory } from './history';
import { machineNamePurpose } from './machineNames';
import { isAddressType, wholeName, type ManagedRecord } from './planRecords';
import { readingKey, readingSchema } from './readDomains';
import { findOwners, findWantedAddress, readAddresses, type KnownAddress } from './recordAddresses';

type Domain = typeof domain.$inferSelect;

/** The nameservers and the record about the domain itself. Changing them can take the whole domain offline. */
export const readOnlyTypes: readonly string[] = ['NS', 'SOA'];

/** Who can have the address of a record. */
interface Known {
  addresses: KnownAddress[];
  guests: { name: string; addresses: string[] }[];
}

const readKnown = (database: Reader): Known => ({
  addresses: readAddresses(database),
  guests: database
    .select({ guest, nodeName: machine.name })
    .from(guest)
    .innerJoin(machine, eq(guest.nodeId, machine.id))
    .where(isNull(guest.goneAt))
    .all()
    .map(({ guest: { name, number, addresses }, nodeName }) => ({
      name: `${name ?? `Guest ${number}`} on ${nodeName ?? 'a Proxmox node'}`,
      addresses: addresses.map(({ address }) => normalizeAddress(address)),
    })),
});

/** Guests are no machines, but their addresses are not somebody else's. */
const findGuest = ({ guests }: Known, content: string) =>
  guests.find(({ addresses }) => addresses.includes(normalizeAddress(content)))?.name ?? null;

const readReading = (database: Reader) => readSavedSetting(database, readingKey, readingSchema);

export function readDomainList(database: Reader, settings: PorkbunSettings): DomainList {
  const reading = readReading(database);
  const known = readKnown(database);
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

function describeDomain(database: Reader, row: Domain, known: Known): DomainRow {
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
      records.filter(({ outside, newAddress, finding }) => outside || newAddress || finding).length +
      names.filter(({ findings }) => findings.length > 0).length,
  };
}

export function readDomainPage(database: Reader, settings: PorkbunSettings, name: string): DomainPage | null {
  const row = database.select().from(domain).where(eq(domain.name, name)).get();
  if (!row) return null;
  const known = readKnown(database);
  return {
    ...describeDomain(database, row, known),
    hasKeys: readPorkbunKeys(settings).state === 'set',
    readingProblem: readReading(database)?.problem ?? null,
    ...(row.managed ? readRecords(database, row, known) : { names: [], others: [] }),
    history: row.managed ? readHistory(database, row.id) : [],
  };
}

/** The bare domain comes first. */
const compareNames = (first: { name: string }, second: { name: string }) =>
  first.name.split('.').length - second.name.split('.').length || first.name.localeCompare(second.name);

function readRecords(database: Reader, { id, name: domainName }: Domain, known: Known) {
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
    const isReachMixed = group.some(({ reach }) => reach !== first.reach);
    const ofName = rows.filter(({ type, name }) => isAddressType(type) && name === first.name);
    return [
      {
        key,
        name: wholeName(domainName, first),
        owner: first.owner,
        isMachineName: first.purpose === machineNamePurpose,
        reach: isReachMixed ? null : first.reach,
        machineId: first.machineId,
        runsOn:
          runsOnMachineId === null
            ? null
            : { machineId: runsOnMachineId, machineName: machineNames.get(runsOnMachineId) ?? '' },
        records,
        findings: [
          ...(['internet', 'tailnet'].every((wanted) => group.some(({ reach }) => reach === wanted))
            ? ['mixed_reach' as const]
            : []),
          ...listNameFindings(records, ofName.length > group.length),
        ],
        lastMove:
          first.owner === 'fleet' && first.purpose !== machineNamePurpose
            ? findLastMove(
                database,
                group.map(({ id: recordId }) => recordId),
              )
            : null,
        takeOverProblem: findTakeOverProblem(ofName),
      },
    ];
  });
  const others = rows
    .filter(({ type }) => !isAddressType(type))
    .map((row): OtherRecord => ({
      ...describeShown(domainName, row, known),
      isReadOnly: readOnlyTypes.includes(row.type),
    }));
  return { names: names.sort(compareNames), others: others.sort(compareNames) };
}

function describeShown(domainName: string, row: ManagedRecord, known: Known): ShownRecord {
  const { id, type, content, ttl, prio, owner, outside } = row;
  // Visitors get what is at the provider, so that is what the machines are looked up for.
  const present = outside?.state === 'changed' ? { ...row, ...outside } : row;
  const owners = findOwners(known.addresses, present).map(describeOwner);
  const guestName = owners.length === 0 && isAddressType(present.type) ? findGuest(known, present.content) : null;
  const wanted = outside ? null : findWantedAddress(known.addresses, row);
  return {
    id,
    type,
    name: wholeName(domainName, row),
    content,
    ttl,
    prio,
    owner,
    chosenAddressId: row.machineAddressId,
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
    guest: guestName,
    finding: outside?.state === 'deleted' || guestName ? null : findAddressFinding(present, owners),
    isForEmail: isUsedForEmail(row) || isUsedForEmail(present),
    isMachineName: row.purpose === machineNamePurpose,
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

function findAddressFinding(
  { type, content }: { type: string; content: string },
  owners: readonly AddressOwner[],
): RecordFinding | null {
  if (!isAddressType(type)) return null;
  if (owners.length === 0) {
    return describeAddress(content).scope === 'public' ? 'unknown_public_address' : 'unknown_private_address';
  }
  return owners.every(({ isMissing }) => isMissing) ? 'missing_address' : null;
}

function listNameFindings(records: readonly ShownRecord[], hasOtherEntry: boolean): NameFinding[] {
  const present = records.filter(({ outside }) => outside?.state !== 'deleted');
  const findings: NameFinding[] = [];
  if (hasOtherEntry) findings.push('several_entries');
  const [first, ...others] = present;
  const isElsewhere = ({ owners }: ShownRecord) =>
    !owners.some(({ machineId }) => first?.owners.some((owner) => owner.machineId === machineId));
  if (first && first.owners.length > 0 && others.some((record) => record.owners.length > 0 && isElsewhere(record))) {
    findings.push('different_machines');
  }
  if (first && !hasOtherEntry && present.every(({ type }) => type === 'AAAA')) {
    findings.push('only_ipv6');
  }
  return findings;
}

/** Why Fleet cannot take over A and AAAA records. `records` are all of that name. */
export function findTakeOverProblem(records: readonly ManagedRecord[]): string | null {
  if (records.some(({ owner, purpose }) => owner === 'fleet' && purpose === machineNamePurpose)) {
    return 'This is the name of a machine, which Fleet keeps itself. Remove the other record at Porkbun';
  }
  const types = records.map(({ type }) => type);
  return new Set(types).size < types.length
    ? 'This name has several addresses of the same kind. Fleet points a name at one machine, so change this one at Porkbun'
    : null;
}
