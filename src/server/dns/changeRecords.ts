import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsChange, dnsRecord, domain, job, jobStep, machine, machineAddress } from '../database/schema';
import { recordEvent } from '../events/events';
import { DnsProviderError, logProviderFailure, type DnsProvider, type DomainCheck } from '../integrations/dnsProvider';
import {
  describeRecord,
  describeValue,
  findOtherTtls,
  noteOf,
  type ManagedRecord,
  type SettledChange,
  type UnfinishedChange,
  wholeName,
} from './planRecords';
import { linkToMachine, readAddresses } from './recordAddresses';
import { columnsOf, noLink, savedRecordOf, savedRecordSchema, type SavedRecord } from './savedRecord';

/** What every change to the records of one domain works with. */
export interface Zone {
  database: Database;
  provider: DnsProvider;
  domainId: string;
  domainName: string;
  /** Who is named in the history. */
  actor: string;
  /** What the owner saved at once, when that is what is being made. Null for a look that changes nothing. */
  saveId: string | null;
  /** Takes a sentence for the owner about what was done, or what there is to know. */
  say: (line: string) => void;
  /** Called when a change begins, in the same transaction. Throws when the change should not be made any more. */
  requireCurrent?: (transaction: Transaction) => void;
}

export type ZoneChange =
  /** With `recordId` the new row gets this ID, or an old row whose record is gone is used again. */
  | { action: 'create'; recordId?: string; after: SavedRecord }
  | { action: 'edit'; record: ManagedRecord; after: SavedRecord }
  | { action: 'delete'; record: ManagedRecord };

export interface ChangeReason {
  reason: string;
  /** The same for everything that the owner saved together. */
  saveId: string;
}

/** The records or the domain are not as the owner saw them. The message is for the owner. */
export class RecordsChanged extends Error {}

/** Notes the change first, so that one that is cut off is not forgotten. Never run two calls at once. */
export async function makeChange(zone: Zone, change: ZoneChange, why: ChangeReason) {
  const { database, provider, domainName } = zone;
  const { changeId, record } = beginChange(zone, change, why);
  const after = change.action === 'delete' ? null : change.after;
  let { externalId } = record;
  let warnings: string[];
  try {
    if (change.action === 'create') {
      const { type, name, content, ttl, prio } = change.after;
      const values = { type, name, content, ttl, prio, note: noteOf(record) };
      ({ externalId, warnings } = await provider.create(domainName, values));
    } else if (change.action === 'edit') {
      const { type, name, content, ttl, prio } = change.after;
      // The TTL is the owner's to change at the provider, so it is sent only when it is what changes.
      const values = { type, name, content, prio, ttl: ttl === change.record.ttl ? null : ttl };
      ({ warnings } = await provider.edit(domainName, savedIdOf(record), values));
    } else {
      ({ warnings } = await provider.delete(domainName, savedIdOf(record)));
    }
  } catch (error) {
    if (error instanceof DnsProviderError && error.wasRefused) {
      database.transaction((transaction) => undoChange(transaction, changeId, record));
    }
    throw error;
  }
  zone.say(
    database.transaction((transaction) =>
      finishChange(transaction, zone, { changeId, record, after, externalId, actor: zone.actor }),
    ),
  );
  warnings.forEach(zone.say);
}

function savedIdOf({ externalId }: ManagedRecord): string {
  if (externalId === null) throw new Error('A DNS record without an ID was not settled');
  return externalId;
}

const beginChange = (
  { database, domainId, actor, requireCurrent }: Zone,
  change: ZoneChange,
  { reason, saveId }: ChangeReason,
) =>
  database.transaction(
    (transaction) => {
      // Looked at here, because the owner can turn Managed off while the provider is asked for the records.
      const target = transaction.select().from(domain).where(eq(domain.id, domainId)).get();
      if (!target?.managed) {
        throw new RecordsChanged(`${target?.name ?? 'This domain'} is not managed by Fleet any more, so Fleet stopped`);
      }
      requireCurrent?.(transaction);
      const record = change.action === 'create' ? insertRecord(transaction, domainId, change) : change.record;
      const { id: changeId } = transaction
        .insert(dnsChange)
        .values({
          dnsRecordId: record.id,
          domainId,
          before: change.action === 'create' ? null : presentRecordOf(transaction, change.record),
          after: change.action === 'delete' ? null : change.after,
          reason,
          saveId,
          actor,
          changedAt: new Date(),
          result: 'pending',
        })
        .returning({ id: dnsChange.id })
        .get();
      return { changeId, record };
    },
    { behavior: 'immediate' },
  );

function insertRecord(
  transaction: Transaction,
  domainId: string,
  { recordId, after }: Extract<ZoneChange, { action: 'create' }>,
): ManagedRecord {
  // An old row keeps the note that its record was deleted until there is a new one, so that the owner is asked again when
  // this one is never made.
  const values = {
    ...columnsOf(keepValidLink(transaction, after)),
    domainId,
    owner: 'fleet',
    externalId: null,
  } as const;
  return transaction
    .insert(dnsRecord)
    .values({ ...(recordId && { id: recordId }), ...values })
    .onConflictDoUpdate({ target: dnsRecord.id, set: values })
    .returning()
    .get();
}

/**
 * An address can be removed from a machine between the decision and the change, or before an undo. The record then keeps its
 * value and follows no machine, because the database refuses a link to nothing.
 */
export function keepValidLink(database: Reader, after: SavedRecord): SavedRecord {
  const { link } = after;
  if (!link) return after;
  const exists = (id: string | null, table: typeof machine | typeof machineAddress) =>
    id === null || database.select({ id: table.id }).from(table).where(eq(table.id, id)).get() !== undefined;
  const { groupId, runsOnMachineId } = link;
  if (!exists(link.machineId, machine) || !exists(link.machineAddressId, machineAddress)) {
    return { ...after, link: { ...noLink, groupId } };
  }
  return exists(runsOnMachineId, machine) ? after : { ...after, link: { ...link, runsOnMachineId: null } };
}

type FinishedChange = Omit<SettledChange, 'wasMade' | 'saveId'>;

/** Gives the sentence about it for the output of the job that made it. */
function finishChange(transaction: Transaction, zone: Zone, finished: FinishedChange): string {
  const { changeId, record, after, externalId, actor } = finished;
  transaction.update(dnsChange).set({ result: 'succeeded' }).where(eq(dnsChange.id, changeId)).run();
  if (after) {
    const { ttl, ...columns } = columnsOf(keepValidLink(transaction, after));
    transaction
      .update(dnsRecord)
      // A TTL that did not change can have been read again since the change was planned.
      .set({ ...columns, ...(ttl !== record.ttl && { ttl }), externalId, outside: null, lastSyncedAt: new Date() })
      .where(eq(dnsRecord.id, record.id))
      .run();
  } else {
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
  }
  const before = record.externalId === null ? null : presentRecordOf(transaction, record);
  const message = describeStep(zone.domainName, before, after);
  recordForMachines(transaction, [record.machineId, after?.link?.machineId], message, actor);
  return message;
}

function describeStep(domainName: string, before: SavedRecord | null, after: SavedRecord | null): string {
  const record = after ?? before;
  if (!record) return 'Nothing changed';
  const ttls = findOtherTtls(before, after);
  const describe = (side: SavedRecord | null, ttl: number | undefined) =>
    `${side ? describeValue(side) : 'none'}${ttl === undefined ? '' : ` (TTL ${ttl})`}`;
  const formerName = before && before.name !== record.name ? `, before ${wholeName(domainName, before)}` : '';
  const values = `${describe(before, ttls?.before)} → ${describe(after, ttls?.after)}`;
  return `${describeRecord(domainName, record)}${formerName}: ${values}`;
}

/** What visitors got before the change. That is not what Fleet saved when somebody else had changed it. */
function presentRecordOf(database: Reader, record: ManagedRecord): SavedRecord | null {
  const { outside } = record;
  const saved = savedRecordOf(record);
  if (!outside) return saved;
  if (outside.state === 'deleted') return null;
  const { type, name, content, ttl, prio } = outside;
  const values = { type, name, content, ttl, prio };
  if (type === record.type && content === record.content) return { ...values, link: saved.link };
  const [link = noLink] = linkToMachine(readAddresses(database), [values], record.groupId);
  return { ...values, link };
}

/** Each machine that a record points at, or did, has it in its events. Without a machine it is an event of Fleet. */
export function recordForMachines(
  transaction: Transaction,
  machineIds: readonly (string | null | undefined)[],
  message: string,
  actor: string,
) {
  const known = new Set(machineIds.flatMap((machineId) => machineId ?? []));
  for (const machineId of known.size > 0 ? known : [null]) {
    recordEvent(transaction, { machineId, type: 'dns_changed', message, actor });
  }
}

/** `record` is the row as it was before the change. A new one goes, unless the owner still has to decide about it. */
function undoChange(transaction: Transaction, changeId: string, record: ManagedRecord) {
  transaction.update(dnsChange).set({ result: 'failed' }).where(eq(dnsChange.id, changeId)).run();
  if (record.externalId === null && !record.outside)
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
  else transaction.update(dnsRecord).set(record).where(eq(dnsRecord.id, record.id)).run();
}

/** Changes that were cut off after they were sent. Only the provider's records say whether they were made. */
export const listUnfinishedChanges = (database: Reader, domainId: string): UnfinishedChange[] =>
  database
    .select({ change: dnsChange, record: dnsRecord })
    .from(dnsChange)
    .innerJoin(dnsRecord, eq(dnsChange.dnsRecordId, dnsRecord.id))
    .where(and(eq(dnsChange.result, 'pending'), eq(dnsChange.domainId, domainId)))
    .all()
    .map(({ change, record }) => ({
      changeId: change.id,
      saveId: change.saveId,
      actor: change.actor,
      record,
      after: change.after === null ? null : savedRecordSchema.parse(change.after),
    }));

export function settleChanges(transaction: Transaction, zone: Zone, settled: readonly SettledChange[]) {
  for (const change of settled) {
    if (!change.wasMade) {
      undoChange(transaction, change.changeId, change.record);
      continue;
    }
    const message = finishChange(transaction, zone, change);
    const isOfOtherJob =
      change.saveId !== null && change.saveId !== zone.saveId && addToOutput(transaction, change.saveId, message);
    if (!isOfOtherJob) zone.say(message);
  }
}

/** For a job that ended before it knew that its change was made. False when none is known, such as for the names of a machine. */
function addToOutput(transaction: Transaction, saveId: string, message: string): boolean {
  const step = transaction
    .select({ id: jobStep.id })
    .from(jobStep)
    .innerJoin(job, eq(jobStep.jobId, job.id))
    .where(and(eq(jobStep.key, 'change_records'), sql`json_extract(${job.parameters}, '$.save.saveId') = ${saveId}`))
    .orderBy(desc(job.createdAt))
    .get();
  if (!step) return false;
  const line = `Found out later: ${message}\n`;
  transaction
    .update(jobStep)
    .set({ output: sql`${jobStep.output} || ${line}` })
    .where(eq(jobStep.id, step.id))
    .run();
  return true;
}

/** Notes in the history what somebody else did, or what the owner decided without a change at the provider. */
export function noteChange(
  transaction: Transaction,
  {
    record,
    after,
    actor,
    reason,
    saveId,
  }: ChangeReason & { record: ManagedRecord; after: SavedRecord | null; actor: string },
) {
  transaction
    .insert(dnsChange)
    .values({
      dnsRecordId: record.id,
      domainId: record.domainId,
      before: savedRecordOf(record),
      after,
      reason,
      saveId,
      actor,
      changedAt: new Date(),
      result: 'succeeded',
    })
    .run();
}

/** Finds out whether changes to the domain have an effect. Neither a problem nor a failed check stops Fleet. */
export async function checkBeforeFirstChange({
  database,
  provider,
  domainId,
  domainName,
  say,
}: Omit<Zone, 'actor'>): Promise<void> {
  let check: DomainCheck;
  try {
    check = await provider.checkDomain(domainName);
  } catch (error) {
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('The domain could not be checked', error);
    return;
  }
  const { areNameserversOk, problems } = check;
  database.update(domain).set({ nameserversOk: areNameserversOk }).where(eq(domain.id, domainId)).run();
  if (areNameserversOk === false) {
    say(`${domainName} does not use the nameservers of Porkbun, so these names have no effect yet`);
  }
  problems.forEach((problem) => say(`Porkbun reports a problem with ${domainName}: ${problem}`));
}
