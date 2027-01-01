import { and, asc, eq } from 'drizzle-orm';
import type { RecordSuggestion } from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machine, service } from '../database/schema';
import { machineNamePurpose } from '../dns/machineNames';
import { isAddressType, wholeName } from '../dns/planRecords';
import { findOwners, readAddresses, type KnownAddress } from '../dns/recordAddresses';
import { isWildcardHost, normalizeHost } from './hostNames';

const aliasTypes: readonly string[] = ['CNAME', 'ALIAS'];
const mostAliases = 5;
const unnamedMachine = 'a machine without a name';

/** What Dokploy serves, by name. One name can be on two machines, such as during a move. */
function listServedHosts(database: Reader) {
  const hosts = new Map<string, { serviceName: string; machineId: string; machineName: string }[]>();
  const rows = database
    .select({ service, machineName: machine.name })
    .from(service)
    .innerJoin(machine, eq(service.machineId, machine.id))
    .where(eq(service.source, 'dokploy'))
    .orderBy(asc(service.name))
    .all();
  for (const { service: row, machineName } of rows) {
    for (const host of new Set(row.domains.map(normalizeHost))) {
      const place = { serviceName: row.name, machineId: row.machineId, machineName: machineName ?? unnamedMachine };
      hosts.set(host, [...(hosts.get(host) ?? []), place]);
    }
  }
  return hosts;
}

/** The records of the managed domains as they are at the provider, by whole name. */
function listRecords(database: Reader) {
  const records = new Map<string, { row: typeof dnsRecord.$inferSelect; type: string; content: string }[]>();
  const rows = database
    .select({ row: dnsRecord, domainName: domain.name })
    .from(dnsRecord)
    .innerJoin(domain, and(eq(dnsRecord.domainId, domain.id), eq(domain.managed, true)))
    .all();
  for (const { row, domainName } of rows) {
    if (row.outside?.state === 'deleted') continue;
    const present = row.outside ?? row;
    const { type, content } = present;
    const whole = wholeName(domainName, present);
    records.set(whole, [...(records.get(whole) ?? []), { row, type, content }]);
  }
  return records;
}
type Records = ReturnType<typeof listRecords>;

/** What DNS answers for a name: its own records, else those of the nearest wildcard. */
function findRecords(records: Records, name: string) {
  const own = records.get(name);
  if (own) return own;
  const parts = name.split('.');
  for (let index = 1; index < parts.length; index += 1) {
    const wildcard = records.get(`*.${parts.slice(index).join('.')}`);
    if (wildcard) return wildcard;
  }
  return [];
}

/** The address records that a name leads to, or null when an alias goes to a name whose records Fleet does not have. */
function followName(records: Records, name: string) {
  let found = findRecords(records, name);
  for (let step = 0; step < mostAliases; step += 1) {
    const alias = found.find(({ type }) => aliasTypes.includes(type));
    if (!alias) return found.filter(({ type }) => isAddressType(type));
    found = findRecords(records, normalizeHost(alias.content.replace(/\.$/, '')));
    if (found.length === 0) return null;
  }
  return null;
}

/** The machines that the records lead to, also through another one that passes visitors on. Null when one is not of Fleet. */
function findMachines(known: readonly KnownAddress[], found: NonNullable<ReturnType<typeof followName>>) {
  const machines = new Map<string, string>();
  for (const { row, type, content } of found) {
    const owners = findOwners(known, { ...row, type, content }).filter(({ address }) => address.status === 'active');
    if (owners.length === 0) return null;
    for (const { address, machineName } of owners) machines.set(address.machineId, machineName);
    if (row.runsOnMachineId) machines.set(row.runsOnMachineId, '');
  }
  return machines;
}

/**
 * The names in Dokploy that need a record: one without any, or one whose records lead to another machine of Fleet than the service
 * is on. Only for domains that Fleet manages and has read. Says nothing when the addresses are of somebody else, such as a CDN.
 */
export function suggestRecords(database: Reader): RecordSuggestion[] {
  const domains = database
    .select()
    .from(domain)
    .where(eq(domain.managed, true))
    .all()
    .filter(({ lastSyncedAt }) => lastSyncedAt !== null)
    // Of two that fit, such as `example.dev` and `lab.example.dev`, the longer one has the record.
    .sort((first, second) => second.name.length - first.name.length);
  const records = listRecords(database);
  const known = readAddresses(database);
  return [...listServedHosts(database)].flatMap(([host, places]): RecordSuggestion[] => {
    const owner = domains.find(({ name }) => host === name || host.endsWith(`.${name}`));
    const [first] = places;
    if (!owner || !first || isWildcardHost(host)) return [];
    const suggestion = { host, domainName: owner.name, ...first };
    const found = followName(records, host);
    if (found === null) return [];
    if (found.length === 0) return [{ ...suggestion, present: null }];
    const machines = findMachines(known, found);
    if (!machines || places.some(({ machineId }) => machines.has(machineId))) return [];
    const own = records
      .get(host)
      ?.find(({ row, type }) => isAddressType(type) && row.owner === 'fleet' && row.purpose !== machineNamePurpose);
    const machineName = [...new Set([...machines.values()].filter(Boolean))].join(' and ');
    return [{ ...suggestion, present: { machineName, recordId: own?.row.id ?? null } }];
  });
}
