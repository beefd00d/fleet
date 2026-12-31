import type { SeenRecord, ShownRecord } from '../../shared';

/** What the owner sees, for the server to compare. */
export const seenRecordOf = ({ id, type, name, content, prio, ttl }: ShownRecord): SeenRecord => ({
  recordId: id,
  type,
  name,
  content,
  prio,
  ttl,
});

/** The part before the domain. The owner may type the whole name. Empty for the bare domain. */
export function withoutDomain(text: string, domainName: string | undefined): string {
  const name = text.trim().toLowerCase().replace(/\.$/, '');
  if (domainName === undefined) return name;
  if (name === domainName) return '';
  return name.endsWith(`.${domainName}`) ? name.slice(0, -domainName.length - 1) : name;
}
