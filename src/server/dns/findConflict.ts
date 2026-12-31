import { and, eq, inArray } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsRecord, domain } from '../database/schema';
import type { DnsRecordValues } from '../integrations/dnsProvider';
import { isAddressType, isSameRecord, pointingTypes, wholeName } from './planRecords';

/** Their value is the name that visitors get the addresses of. */
const hostTypes = ['CNAME', 'ALIAS'];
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
  if (alias) return `${name} already has a CNAME record to ${alias.content}, and nothing else can be beside one`;
  const [other] = beside;
  if (record.type === 'CNAME' && other) {
    return `${name} already has a record of type ${other.type}, and a CNAME cannot be beside another one`;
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
  const targets = new Map(
    database
      .select({ row: dnsRecord, domainName: domain.name })
      .from(dnsRecord)
      .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
      .where(and(eq(domain.managed, true), inArray(dnsRecord.type, hostTypes)))
      .all()
      .filter(({ row }) => !exceptIds.includes(row.id) && row.outside?.state !== 'deleted')
      .map(({ row, domainName: ofDomain }) => {
        const present = row.outside?.state === 'changed' ? row.outside : row;
        return [wholeName(ofDomain, present), targetOf(present)];
      }),
  );
  const name = wholeName(domainName, record);
  const passed = [targetOf(record)];
  for (let next = targets.get(passed[0] ?? ''); next !== undefined; next = targets.get(next)) {
    if (next === name) return `${name} would lead back to itself: ${[name, ...passed, name].join(' → ')}`;
    if (passed.includes(next)) return null;
    passed.push(next);
  }
  return null;
}
