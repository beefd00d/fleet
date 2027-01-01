import { and, eq } from 'drizzle-orm';
import type { RecordSuggestion } from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machine } from '../database/schema';
import { findAnswering } from '../dns/findConflict';
import { machineNamePurpose } from '../dns/machineNames';
import { isAddressType, wholeName } from '../dns/planRecords';
import { findOwners, readAddresses, type KnownAddress } from '../dns/recordAddresses';
import { listDokployServices } from '../services/saveDokployServices';
import { isWildcardHost, normalizeHost } from './hostNames';

const aliasTypes: readonly string[] = ['CNAME', 'ALIAS'];
const mostAliases = 5;
const unnamedMachine = 'a machine without a name';

/** What Dokploy serves, by name. One name can be on two machines, such as during a move. */
function listServedHosts(database: Reader) {
  const hosts = new Map<string, { serviceName: string; machineId: string; machineName: string }[]>();
  const names = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map(({ id, name }) => [id, name]),
  );
  for (const row of listDokployServices(database)) {
    const machineName = names.get(row.machineId);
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
const findRecords = (records: Records, name: string) => records.get(findAnswering(records, name) ?? '') ?? [];

/** Whether another DNS server answers for the name, because it or a name above it in the domain has NS records. */
function isDelegated(records: Records, host: string, domainName: string) {
  const labels = host.slice(0, -domainName.length - 1).split('.');
  return (
    host !== domainName &&
    labels.some((_, index) =>
      records.get([...labels.slice(index), domainName].join('.'))?.some(({ type }) => type === 'NS'),
    )
  );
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

/** The records that lead to none of these machines, with where they lead. Null when one leads to an address that is not of Fleet. */
function findWrongRecords(
  known: readonly KnownAddress[],
  found: NonNullable<ReturnType<typeof followName>>,
  servedFrom: ReadonlySet<string>,
) {
  const wrong: { recordId: string; machineNames: string[] }[] = [];
  for (const { row, type, content } of found) {
    const owners = findOwners(known, { ...row, type, content }).filter(({ address }) => address.status === 'active');
    if (owners.length === 0) return null;
    const isRight =
      owners.some(({ address }) => servedFrom.has(address.machineId)) ||
      // Another machine that passes visitors on.
      (row.runsOnMachineId !== null && servedFrom.has(row.runsOnMachineId));
    if (!isRight) wrong.push({ recordId: row.id, machineNames: owners.map(({ machineName }) => machineName) });
  }
  return wrong;
}

/**
 * The names in Dokploy that need a record: one without any, or one whose records lead to another machine of Fleet than the service
 * is on. Only for domains that Fleet manages and has read. Says nothing when the addresses are of somebody else, such as a CDN.
 */
export function suggestRecords(database: Reader): RecordSuggestion[] {
  const domains = database
    .select()
    .from(domain)
    .all()
    // Of two that fit, such as `example.dev` and `lab.example.dev`, the longer one has the record, also when Fleet does not manage it.
    .sort((first, second) => second.name.length - first.name.length);
  const records = listRecords(database);
  const known = readAddresses(database);
  return [...listServedHosts(database)].flatMap(([host, places]): RecordSuggestion[] => {
    const owner = domains.find(({ name }) => host === name || host.endsWith(`.${name}`));
    const [first] = places;
    if (!owner?.managed || !owner.lastSyncedAt || !first || isWildcardHost(host)) return [];
    if (isDelegated(records, host, owner.name)) return [];
    const suggestion = { host, domainName: owner.name, ...first };
    const found = followName(records, host);
    if (found === null) return [];
    if (found.length === 0) return [{ ...suggestion, present: null }];
    const wrong = findWrongRecords(known, found, new Set(places.map(({ machineId }) => machineId)));
    if (!wrong || wrong.length === 0) return [];
    const own = records.get(host) ?? [];
    const editable = own.find(
      ({ row }) =>
        wrong.some(({ recordId }) => recordId === row.id) &&
        row.owner === 'fleet' &&
        row.purpose !== machineNamePurpose,
    );
    return [
      {
        ...suggestion,
        present: {
          machineName: [...new Set(wrong.flatMap(({ machineNames }) => machineNames))].join(' and '),
          recordId: editable?.row.id ?? null,
          isAlias: own.some(({ type }) => aliasTypes.includes(type)),
        },
      },
    ];
  });
}
