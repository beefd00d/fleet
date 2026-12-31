import { isAddressType, isSameRecord, pointingTypes, wholeName } from './planRecords';
import type { DnsRecordValues } from '../integrations/dnsProvider';

/** Their value is the name that visitors get the addresses of. */
const hostTypes: readonly string[] = ['CNAME', 'ALIAS'];

/**
 * Why a record cannot be beside the others of its domain, as a sentence without a period, or null. `others` are those that
 * will be there with it, without the record itself.
 */
export function findConflict(
  domain: string,
  record: DnsRecordValues,
  others: readonly DnsRecordValues[],
): string | null {
  const name = wholeName(domain, record);
  if (record.type === 'CNAME' && record.name === '') {
    return `${name} is the bare domain, which cannot have a CNAME record. Use an ALIAS record`;
  }
  if (hostTypes.includes(record.type) && record.content.toLowerCase().replace(/\.$/, '') === name) {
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
