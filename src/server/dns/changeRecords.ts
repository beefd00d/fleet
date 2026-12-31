import { and, eq } from 'drizzle-orm';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsChange, dnsRecord, domain } from '../database/schema';
import { recordEvent } from '../events/events';
import { DnsProviderError, logProviderFailure, type DnsProvider, type DomainCheck } from '../integrations/dnsProvider';
import { describeRecord, noteOf, type ManagedRecord, type SettledChange, type UnfinishedChange } from './planRecords';
import { columnsOf, savedRecordOf, savedRecordSchema, type SavedRecord } from './savedRecord';

/** What every change to the records of one domain works with. */
export interface Zone {
  database: Database;
  provider: DnsProvider;
  domainId: string;
  domainName: string;
  /** Who is named in the history. */
  actor: string;
  /** Takes a sentence for the owner about what was done, or what there is to know. */
  say: (line: string) => void;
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

/** Notes the change first, so that one that is cut off is not forgotten. Never run two calls at once. */
export async function makeChange(zone: Zone, change: ZoneChange, why: ChangeReason) {
  const { database, provider, domainName } = zone;
  const { changeId, record, previous } = beginChange(zone, change, why);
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
      database.transaction((transaction) => undoChange(transaction, changeId, previous ?? record));
    }
    throw error;
  }
  database.transaction((transaction) =>
    finishChange(transaction, zone, { changeId, record, after, externalId, actor: zone.actor }),
  );
  warnings.forEach(zone.say);
}

function savedIdOf({ externalId }: ManagedRecord): string {
  if (externalId === null) throw new Error('A DNS record without an ID was not settled');
  return externalId;
}

const beginChange = ({ database, domainId, actor }: Zone, change: ZoneChange, { reason, saveId }: ChangeReason) =>
  database.transaction(
    (transaction) => {
      const previous =
        change.action === 'create' && change.recordId ? findRecord(transaction, change.recordId) : undefined;
      const record = change.action === 'create' ? insertRecord(transaction, domainId, change) : change.record;
      const { id: changeId } = transaction
        .insert(dnsChange)
        .values({
          dnsRecordId: record.id,
          domainId,
          before: change.action === 'create' ? null : savedRecordOf(change.record),
          after: change.action === 'delete' ? null : change.after,
          reason,
          saveId,
          actor,
          changedAt: new Date(),
          result: 'pending',
        })
        .returning({ id: dnsChange.id })
        .get();
      return { changeId, record, previous };
    },
    { behavior: 'immediate' },
  );

const findRecord = (database: Reader, recordId: string): ManagedRecord | undefined =>
  database.select().from(dnsRecord).where(eq(dnsRecord.id, recordId)).get();

function insertRecord(
  transaction: Transaction,
  domainId: string,
  { recordId, after }: Extract<ZoneChange, { action: 'create' }>,
): ManagedRecord {
  const values = { ...columnsOf(after), domainId, owner: 'fleet', externalId: null, outside: null } as const;
  return transaction
    .insert(dnsRecord)
    .values({ ...(recordId && { id: recordId }), ...values })
    .onConflictDoUpdate({ target: dnsRecord.id, set: values })
    .returning()
    .get();
}

type FinishedChange = Omit<SettledChange, 'wasMade'>;

function finishChange(transaction: Transaction, zone: Zone, finished: FinishedChange) {
  const { changeId, record, after, externalId, actor } = finished;
  transaction.update(dnsChange).set({ result: 'succeeded' }).where(eq(dnsChange.id, changeId)).run();
  if (after) {
    const { ttl, ...columns } = columnsOf(after);
    transaction
      .update(dnsRecord)
      // A TTL that did not change can have been read again since the change was planned.
      .set({ ...columns, ...(ttl !== record.ttl && { ttl }), externalId, outside: null, lastSyncedAt: new Date() })
      .where(eq(dnsRecord.id, record.id))
      .run();
  } else {
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
  }
  const before = record.externalId === null ? 'none' : (contentAtProvider(record) ?? 'none');
  const message = `${describeRecord(zone.domainName, after ?? record)}: ${before} → ${after?.content ?? 'none'}`;
  recordForMachines(transaction, [record.machineId, after?.link?.machineId], message, actor);
  zone.say(message);
}

/** What visitors got before the change. That is not what Fleet saved when somebody else had changed it. */
const contentAtProvider = ({ outside, content }: ManagedRecord) => {
  if (!outside) return content;
  return outside.state === 'changed' ? outside.content : null;
};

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

/** `record` is the row as it was before the change. */
function undoChange(transaction: Transaction, changeId: string, record: ManagedRecord) {
  transaction.update(dnsChange).set({ result: 'failed' }).where(eq(dnsChange.id, changeId)).run();
  if (record.externalId === null) transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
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
      actor: change.actor,
      record,
      after: change.after === null ? null : savedRecordSchema.parse(change.after),
    }));

export function settleChanges(transaction: Transaction, zone: Zone, settled: readonly SettledChange[]) {
  for (const change of settled) {
    if (change.wasMade) finishChange(transaction, zone, change);
    else undoChange(transaction, change.changeId, change.record);
  }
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
