import type { dnsRecord } from '../database/schema';
import type { DnsRecordValues, PresentDnsRecord } from '../integrations/dnsProvider';
import { describeAddress } from '../machines/addressScope';

export type ManagedRecord = typeof dnsRecord.$inferSelect;

export type RecordChange =
  | { action: 'create'; after: DnsRecordValues }
  | { action: 'edit'; record: ManagedRecord; after: DnsRecordValues }
  | { action: 'delete'; record: ManagedRecord };

export interface RecordPlan {
  /** In the order in which they are made. Old names go last, so that a machine always has one. */
  changes: RecordChange[];
  /** Changed outside Fleet to just what Fleet wants, so only Fleet's own copy is behind. */
  alreadyRight: { record: ManagedRecord; after: DnsRecordValues }[];
  notes: string[];
  /** Why nothing may be changed. */
  conflicts: string[];
}

const addressTypes: readonly string[] = ['A', 'AAAA'];
/** Types that decide where visitors of a name go. */
const pointingTypes: readonly string[] = [...addressTypes, 'CNAME', 'ALIAS'];

/** Compares what a record means, not how it is written. */
const contentOf = ({ type, content }: DnsRecordValues) =>
  addressTypes.includes(type) ? describeAddress(content).address : content.toLowerCase().replace(/\.$/, '');

export const isSameName = (first: DnsRecordValues, second: DnsRecordValues) =>
  first.type === second.type && first.name === second.name;

export const isSameRecord = (first: DnsRecordValues, second: DnsRecordValues) =>
  isSameName(first, second) && contentOf(first) === contentOf(second);

export const describeRecord = (domain: string, { type, name }: DnsRecordValues) =>
  `${type} ${[name, domain].filter(Boolean).join('.')}`;

interface PlanInput {
  domain: string;
  wanted: readonly DnsRecordValues[];
  /** The machine's records that Fleet made. Each has an `externalId` that is in `present`. */
  managed: readonly ManagedRecord[];
  present: readonly PresentDnsRecord[];
  /** Types that are left as they are, because the machine's address is missing at the moment. */
  untouchedTypes: readonly string[];
}

/** Decides what to change. Records that Fleet did not make, or that were changed outside Fleet, are never in `changes`. */
export function planRecords({ domain, wanted, managed, present, untouchedTypes }: PlanInput): RecordPlan {
  const plan: RecordPlan = { changes: [], alreadyRight: [], notes: [], conflicts: [] };
  const describe = (record: DnsRecordValues) => describeRecord(domain, record);
  // One of Fleet's records that got another name outside Fleet is in the way there like any other.
  const isInPlace = (found: PresentDnsRecord) =>
    managed.some((record) => record.externalId === found.externalId && isSameName(record, found));
  const foreign = present.filter((record) => !isInPlace(record));

  foreign
    .filter((record) => !wanted.some((target) => isSameRecord(target, record)))
    .filter((record) =>
      wanted.some(
        ({ type, name }) => name === record.name && (type === 'CNAME' || pointingTypes.includes(record.type)),
      ),
    )
    .forEach((record) =>
      plan.conflicts.push(
        `${describe(record)} already exists with the value ${record.content}, and Fleet does not keep it for this machine. ` +
          'Remove it at Porkbun, or give the machine another name',
      ),
    );

  for (const target of wanted) {
    const isThereAlready = foreign.some((candidate) => isSameRecord(candidate, target));
    const noteRightValue = () =>
      plan.notes.push(`${describe(target)} already has the right value from outside Fleet. Fleet will not change it`);
    const record = managed.find((candidate) => isSameName(candidate, target));
    const found = record && present.find(({ externalId }) => externalId === record.externalId);
    if (!record || !found) {
      if (isThereAlready) {
        noteRightValue();
      } else {
        plan.changes.push({ action: 'create', after: target });
      }
    } else if (isSameRecord(found, target)) {
      if (!isSameRecord(record, target)) plan.alreadyRight.push({ record, after: target });
    } else if (!isSameRecord(found, record)) {
      plan.conflicts.push(
        `${describe(record)} was changed outside Fleet: Fleet saved ${record.content}, and now it is ` +
          `${describe(found)} with the value ${found.content}. Fleet wants ${target.content}. ` +
          'Change it back or delete it at Porkbun, then try again',
      );
    } else if (isThereAlready) {
      // Two records with the same value are refused, and the other one is enough.
      noteRightValue();
      plan.changes.push({ action: 'delete', record });
    } else {
      plan.changes.push({ action: 'edit', record, after: target });
    }
  }

  for (const record of managed.filter((candidate) => !wanted.some((target) => isSameName(candidate, target)))) {
    const found = present.find(({ externalId }) => externalId === record.externalId);
    if (untouchedTypes.includes(record.type)) {
      plan.notes.push(`${describe(record)} stays, although ${record.content} was not found on the machine lately`);
    } else if (found && isSameRecord(found, record)) {
      plan.changes.push({ action: 'delete', record });
    } else {
      plan.notes.push(
        `${describe(record)} is no longer needed, but was changed outside Fleet, so Fleet leaves it alone`,
      );
    }
  }
  return plan;
}
