import { eq } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsRecord, domain } from '../database/schema';
import type { DnsRecordValues } from '../integrations/dnsProvider';
import { isAddressType, isSameRecord, pointingTypes, wholeName } from './planRecords';

/** Their value is the name that visitors get the addresses of. */
const hostTypes: readonly string[] = ['CNAME', 'ALIAS'];
const targetOf = ({ content }: DnsRecordValues) => content.toLowerCase().replace(/\.$/, '');

/**
 * Why a record cannot be beside the others of its domain, as a sentence without a period, or null. `others` are those that
 * will be there with it, without the record itself.
 */
export function findConflict(
  domainName: string,
  record: DnsRecordValues,
  others: readonly DnsRecordValues[],
): string | null {
  const name = wholeName(domainName, record);
  if (record.type === 'CNAME' && record.name === '') {
    return `${name} is the bare domain, which cannot have a CNAME record. Use an ALIAS record`;
  }
  if (hostTypes.includes(record.type) && targetOf(record) === name) {
    return `${name} cannot be an alias of itself`;
  }
  const beside = others.filter((other) => other.name === record.name);
  if (beside.some((other) => isSameRecord(other, record))) {
    return `${name} already has a ${record.type} record with the value ${record.content}`;
  }
  const alias = beside.find(({ type }) => type === 'CNAME');
  if (alias)
    return `${name} already has a CNAME record to ${alias.content}, and a name with a CNAME cannot have other records`;
  const [other] = beside;
  if (record.type === 'CNAME' && other) {
    return `${name} already has a record of type ${other.type}, and a CNAME cannot exist next to another record`;
  }
  const isPointing = pointingTypes.includes(record.type);
  const rival = beside.find(
    ({ type }) =>
      type === record.type || (type === 'ALIAS' && isPointing) || (record.type === 'ALIAS' && isAddressType(type)),
  );
  return isPointing && rival
    ? `${name} already has a record of type ${rival.type} with the value ${rival.content}, and visitors would be sent to both`
    : null;
}

/**
 * Why an alias would lead back to itself over other aliases in the managed domains, as a sentence without a period, or null.
 * Nobody could find an address for any of them. `exceptIds` are the rows that the record replaces.
 */
export function findAliasLoop(
  database: Reader,
  { domainName, record, exceptIds }: { domainName: string; record: DnsRecordValues; exceptIds: readonly string[] },
): string | null {
  if (!hostTypes.includes(record.type)) return null;
  const rows = database
    .select({ row: dnsRecord, ofDomain: domain.name })
    .from(dnsRecord)
    .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
    .where(eq(domain.managed, true))
    .all()
    .filter(({ row }) => !exceptIds.includes(row.id) && row.outside?.state !== 'deleted')
    .map(({ row, ofDomain }) => ({ ofDomain, present: row.outside?.state === 'changed' ? row.outside : row }));
  const present = [...rows, { ofDomain: domainName, present: record }];
  /** The aliases by name, and null for a name that has only other records. */
  const targets = new Map<string, string | null>();
  for (const { ofDomain, present: one } of present) {
    const own = wholeName(ofDomain, one);
    targets.set(own, hostTypes.includes(one.type) ? targetOf(one) : (targets.get(own) ?? null));
  }
  const name = wholeName(domainName, record);
  const passed = [targetOf(record)];
  const unknown: string[] = [];
  for (;;) {
    const current = passed.at(-1) ?? '';
    const answering = findAnswering(targets, current);
    if (answering !== undefined && answering !== current) unknown.push(current);
    if (answering === name) {
      const path = [name, ...passed, ...(current === name ? [] : [name])];
      const loop = `${name} would point back to itself: ${path.join(' → ')}`;
      if (unknown.length === 0) return loop;
      return `${loop}. Fleet does not know of a record for ${unknown.join(' and ')}, so the wildcard applies. If there is a record, choose "Read now" first`;
    }
    const next = answering === undefined ? null : targets.get(answering);
    if (!next || passed.includes(next)) return null;
    passed.push(next);
  }
}

/** The name whose records are given for this one: its own, or those of the nearest `*` above it when it has none. */
export function findAnswering(names: ReadonlyMap<string, unknown>, name: string): string | undefined {
  // A name also exists when only names below it have records.
  const exists = (one: string) => names.has(one) || [...names.keys()].some((other) => other.endsWith(`.${one}`));
  if (exists(name)) return name;
  const parts = name.split('.');
  for (let start = 1; start < parts.length; start += 1) {
    const parent = parts.slice(start).join('.');
    if (names.has(`*.${parent}`)) return `*.${parent}`;
    if (exists(parent)) return undefined;
  }
  return undefined;
}
