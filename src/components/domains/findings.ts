import type { DomainRow, NameFinding, RecordFinding, ShownRecord } from '../../shared';

type Finding = NameFinding | RecordFinding;

/** Stands beside each record or name, so it is short. */
export const findingTexts: Readonly<Record<Finding, string>> = {
  unknown_public_address: 'No machine in Fleet has this address',
  unknown_private_address: 'No machine in Fleet has this address',
  missing_address: 'Not found on the machine lately',
  mixed_reach: 'One record is for the internet and the other for Tailscale only',
  several_entries: 'There is another entry for this name',
  different_machines: 'The records point at different machines',
  only_ipv6: 'Only an IPv6 address',
};

const countRecords = (count: number) =>
  count === 1 ? '1 record points at an address' : `${count} records point at addresses`;
const countNames = (count: number, one: string, many: string) =>
  count === 1 ? `1 name ${one}` : `${count} names ${many}`;

/** Said once for the whole page. A finding whose short text says everything has none. */
const explanations: Readonly<Partial<Record<Finding, (count: number) => string>>> = {
  unknown_public_address: (count) =>
    `${countRecords(count)} that no machine in Fleet has. Such an address may belong to someone else now, who could run a site under your name.`,
  missing_address: (count) =>
    `${countRecords(count)} that Fleet did not find on the machine lately. Visitors may not reach it there.`,
  mixed_reach: (count) =>
    `${countNames(count, 'has', 'have')} one record for the internet and one for Tailscale only. Edit the name to choose one.`,
  several_entries: (count) =>
    `${countNames(count, 'has', 'have')} more than one entry. Visitors get the records of all of them.`,
  different_machines: (count) =>
    `${countNames(count, 'points', 'point')} at different machines. Visitors reach one or the other.`,
  only_ipv6: (count) => `${countNames(count, 'has', 'have')} only an IPv6 address, which some visitors cannot reach.`,
};

/** The boxes with the choice are at the records, so this says on which tab. */
function explainOutside({ names, others }: Pick<DomainRow, 'names' | 'others'>): string[] {
  const isOutside = ({ outside }: ShownRecord) => outside !== null;
  const ofNames = names.flatMap(({ records }) => records).filter(isOutside).length;
  const ofOthers = others.filter(isOutside).length;
  const count = ofNames + ofOthers;
  if (count === 0) return [];
  const tabs = [...(ofNames > 0 ? ['Names'] : []), ...(ofOthers > 0 ? ['Other records'] : [])].join(' and ');
  return [
    `${count === 1 ? '1 record was' : `${count} records were`} changed or deleted outside Fleet. Choose what to keep, under ${tabs}.`,
  ];
}

/** One sentence for each kind of finding on the page. */
export function explainFindings({ names, others }: Pick<DomainRow, 'names' | 'others'>): string[] {
  const found = new Map<Finding, Set<string>>();
  const add = (finding: Finding, subject: string) => found.set(finding, (found.get(finding) ?? new Set()).add(subject));
  // Two entries can have the same name.
  for (const { name, findings } of names) for (const finding of findings) add(finding, name);
  // Another record can have been made one with an address outside Fleet.
  for (const { id, finding } of [...names.flatMap(({ records }) => records), ...others]) if (finding) add(finding, id);
  return [
    ...explainOutside({ names, others }),
    ...[...found].flatMap(([finding, subjects]) => explanations[finding]?.(subjects.size) ?? []),
  ];
}
