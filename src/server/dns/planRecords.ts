import { typesWithPriority, type RecordOutcome, type SeenValues } from '../../shared';
import type { dnsRecord } from '../database/schema';
import type { DnsRecordValues, PresentDnsRecord } from '../integrations/dnsProvider';
import { columnsOf, type SavedRecord } from './savedRecord';
import { describeAddress } from '../machines/addressScope';

export type ManagedRecord = typeof dnsRecord.$inferSelect;

export type RecordChange =
  | { action: 'create'; after: DnsRecordValues }
  | { action: 'edit'; record: ManagedRecord; after: DnsRecordValues }
  | { action: 'delete'; record: ManagedRecord };

/** What happens to one record. The preview shows it, and the job makes `change`, so both always agree. */
export interface PlannedRecord extends DnsRecordValues {
  outcome: RecordOutcome;
  /** The value that is there now. `content` is the one that the record is about. */
  present: string | null;
  wanted: string | null;
  change: RecordChange | null;
  /** For the preview, which shows the name and the values itself. */
  explanation: string | null;
  /** The same as a whole sentence, for the output of a job. */
  message: string | null;
}

export interface RecordPlan {
  /** Changes are in the order in which they are made. Old names go last, so that a machine always has one. */
  records: PlannedRecord[];
  /** Changed outside Fleet to just what Fleet wants, so only Fleet's own copy is behind. */
  alreadyRight: { record: ManagedRecord; after: DnsRecordValues }[];
}

/** A change that was sent, and whose answer never came. */
export interface UnfinishedChange {
  changeId: string;
  saveId: string | null;
  actor: string;
  record: ManagedRecord;
  after: SavedRecord | null;
}

export interface SettledChange extends UnfinishedChange {
  wasMade: boolean;
  externalId: string | null;
}

/** What Fleet's own records are, after a look at the provider. */
export interface CurrentRecords {
  managed: ManagedRecord[];
  settled: SettledChange[];
  /** Deleted outside Fleet. */
  lost: ManagedRecord[];
}

/** Kept with the record at the provider, so that Fleet knows it again when the answer with its ID was lost. */
export const noteOf = ({ id }: ManagedRecord) => `Created by Fleet (${id})`;

/** Finds out from the provider's records which unfinished changes were made, and which records are gone. */
export function findCurrentRecords(
  saved: readonly ManagedRecord[],
  unfinished: readonly UnfinishedChange[],
  present: readonly PresentDnsRecord[],
): CurrentRecords {
  const settled = unfinished.map((change): SettledChange => {
    const { record, after } = change;
    const found = present.find((candidate) =>
      record.externalId === null ? candidate.note === noteOf(record) : candidate.externalId === record.externalId,
    );
    // The TTL counts only when it is what the change was about.
    const hasTtl = found?.ttl === after?.ttl || after?.ttl === record.ttl;
    const wasMade = after === null ? !found : found !== undefined && isUnchanged(found, after) && hasTtl;
    return { ...change, wasMade, externalId: found?.externalId ?? record.externalId };
  });
  const known = saved.flatMap((record): ManagedRecord[] => {
    const change = settled.find((candidate) => candidate.record.id === record.id);
    if (!change) return [record];
    if (!change.wasMade) return record.externalId === null ? [] : [record];
    return change.after ? [{ ...record, ...columnsOf(change.after), externalId: change.externalId }] : [];
  });
  const isPresent = (record: ManagedRecord) => present.some(({ externalId }) => externalId === record.externalId);
  return { managed: known.filter(isPresent), settled, lost: known.filter((record) => !isPresent(record)) };
}

export const isAddressType = (type: string) => type === 'A' || type === 'AAAA';
/** Types that decide where visitors of a name go. */
export const pointingTypes: readonly string[] = ['A', 'AAAA', 'CNAME', 'ALIAS'];

/** A provider can cut a long text into quoted parts, and leave the quotes out of a short one. */
const joinQuoted = (content: string) =>
  content.startsWith('"') && content.endsWith('"') ? content.slice(1, -1).replaceAll(/"\s+"/g, '') : content;

/** Compares what a record means, not how it is written. */
function contentOf({ type, content }: DnsRecordValues): string {
  if (isAddressType(type)) return describeAddress(content).address;
  // Upper and lower case differ in these.
  if (type === 'TXT') return joinQuoted(content);
  if (type === 'CAA') return content.replaceAll('"', '').replaceAll(/\s+/g, ' ').trim();
  return content.toLowerCase().replaceAll(/\s+/g, ' ').replace(/\.$/, '');
}

export const isSameName = (first: DnsRecordValues, second: DnsRecordValues) =>
  first.type === second.type && first.name === second.name;

export const isSameRecord = (first: DnsRecordValues, second: DnsRecordValues) =>
  isSameName(first, second) && contentOf(first) === contentOf(second);

const hasPriority = ({ type }: DnsRecordValues) => typesWithPriority.includes(type);

/** Like `isSameRecord`, also with the priority that some types have. The TTL is the owner's to change at the provider. */
export const isUnchanged = (
  first: DnsRecordValues & { prio: number | null },
  second: DnsRecordValues & { prio: number | null },
) => isSameRecord(first, second) && (!hasPriority(first) || (first.prio ?? 0) === (second.prio ?? 0));

export const wholeName = (domain: string, { name }: DnsRecordValues) => [name, domain].filter(Boolean).join('.');

/** The value with the priority, as the owner reads it. */
export const describeValue = ({ type, content, prio }: DnsRecordValues & { prio: number | null }) =>
  typesWithPriority.includes(type) ? `${prio ?? 0} ${content}` : content;

/** The value, and also the type and the name when they are not those of `other`. */
export const describeBeside = (
  domain: string,
  record: DnsRecordValues & { prio: number | null },
  other: DnsRecordValues,
) =>
  isSameName(record, other) ? describeValue(record) : `${describeRecord(domain, record)} with ${describeValue(record)}`;

/** Null unless both sides have one and they differ. It is all that some changes are about. */
export const findOtherTtls = (before: SavedRecord | null, after: SavedRecord | null) =>
  before && after && before.ttl !== after.ttl ? { before: before.ttl, after: after.ttl } : null;

/** As the pages show it. */
export const seenValuesOf = (domain: string, values: DnsRecordValues & { prio: number | null }): SeenValues => ({
  type: values.type,
  name: wholeName(domain, values),
  content: values.content,
  prio: values.prio,
});

export const describeRecord = (domain: string, record: DnsRecordValues) =>
  `${record.type} ${wholeName(domain, record)}`;

interface PlanInput {
  domain: string;
  wanted: readonly DnsRecordValues[];
  /** The machine's records that Fleet made. Each has an `externalId` that is in `present`. */
  managed: readonly ManagedRecord[];
  present: readonly PresentDnsRecord[];
  /** Types that are left as they are, because the machine's address is missing at the moment. */
  untouchedTypes: readonly string[];
}

/** Decides what to change. No `change` is ever about a record that Fleet did not make or that was changed outside Fleet. */
export function planRecords({ domain, wanted, managed, present, untouchedTypes }: PlanInput): RecordPlan {
  const records: PlannedRecord[] = [];
  const alreadyRight: RecordPlan['alreadyRight'] = [];
  const describe = (record: DnsRecordValues) => describeRecord(domain, record);
  const add = (
    { type, name, content }: DnsRecordValues,
    planned: Pick<PlannedRecord, 'outcome' | 'present' | 'wanted'> & Partial<PlannedRecord>,
  ) => records.push({ type, name, content, change: null, explanation: null, message: null, ...planned });
  // One of Fleet's records that got another name outside Fleet is in the way there like any other.
  const isInPlace = (found: PresentDnsRecord) =>
    managed.some((record) => record.externalId === found.externalId && isSameName(record, found));
  const foreign = present.filter((record) => !isInPlace(record));

  const blocking = foreign
    .filter((record) => !wanted.some((target) => isSameRecord(target, record)))
    .filter((record) =>
      wanted.some(
        ({ type, name }) => name === record.name && (type === 'CNAME' || pointingTypes.includes(record.type)),
      ),
    );
  for (const record of blocking) {
    const explanation =
      'Fleet does not manage it for this machine. Delete it on the Domains page or at Porkbun, or give the machine a different name';
    add(record, {
      outcome: 'conflict',
      present: record.content,
      wanted: wanted.find((target) => isSameName(target, record))?.content ?? null,
      explanation,
      message: `${describe(record)} already exists with the value ${record.content}, and ${explanation}`,
    });
  }

  for (const target of wanted) {
    const same = foreign.find((candidate) => isSameRecord(candidate, target));
    const leaveToOthers = (value: string) =>
      add(target, {
        outcome: 'stay',
        present: value,
        wanted: target.content,
        explanation: 'Already has the right value and was not created by Fleet, so Fleet never changes it',
        message: `${describe(target)} already has the right value and was created outside Fleet. Fleet will not change it`,
      });
    const record = managed.find((candidate) => isSameName(candidate, target));
    const found = record && present.find(({ externalId }) => externalId === record.externalId);
    if (!record || !found) {
      if (same) {
        leaveToOthers(same.content);
      } else if (!blocking.some((candidate) => isSameName(candidate, target))) {
        const change = { action: 'create', after: target } as const;
        add(target, { outcome: 'create', present: null, wanted: target.content, change });
      }
    } else if (isSameRecord(found, target)) {
      add(target, { outcome: 'stay', present: found.content, wanted: target.content });
      if (!isSameRecord(record, target)) alreadyRight.push({ record, after: target });
    } else if (!isSameRecord(found, record)) {
      const advice = 'Change it back or delete it at Porkbun';
      const renamed = isSameName(found, record) ? '' : `. It is now ${describe(found)}`;
      add(record, {
        outcome: 'conflict',
        present: found.content,
        wanted: target.content,
        explanation: `It was changed outside Fleet, which saved ${record.content}${renamed}. ${advice}`,
        message:
          `${describe(record)} was changed outside Fleet: Fleet saved ${record.content}, and now it is ` +
          `${describe(found)} with the value ${found.content}. Fleet wants ${target.content}. ${advice}, then try again`,
      });
    } else if (same) {
      // Two records with the same value are refused, and the other one is enough.
      leaveToOthers(same.content);
      const change = { action: 'delete', record } as const;
      add(record, { outcome: 'remove', present: found.content, wanted: null, change });
    } else {
      const change = { action: 'edit', record, after: target } as const;
      add(target, { outcome: 'change', present: found.content, wanted: target.content, change });
    }
  }

  for (const record of managed.filter((candidate) => !wanted.some((target) => isSameName(candidate, target)))) {
    const found = present.find(({ externalId }) => externalId === record.externalId);
    const value = found?.content ?? null;
    if (untouchedTypes.includes(record.type)) {
      add(record, {
        outcome: 'stay',
        present: value,
        wanted: record.content,
        explanation: 'It stays, although the address was not recently found on the machine',
        message: `${describe(record)} stays, although ${record.content} was not recently found on the machine`,
      });
    } else if (found && isSameRecord(found, record)) {
      const change = { action: 'delete', record } as const;
      add(record, { outcome: 'remove', present: value, wanted: null, change });
    } else {
      add(record, {
        outcome: 'stay',
        present: value,
        wanted: null,
        explanation: 'No longer needed, but it was changed outside Fleet, so Fleet leaves it alone',
        message: `${describe(record)} is no longer needed, but was changed outside Fleet, so Fleet leaves it alone`,
      });
    }
  }
  return { records, alreadyRight };
}
