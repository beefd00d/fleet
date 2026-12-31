import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import {
  isUsedForEmail,
  type ChangeResult,
  type ManagedChange,
  type OutsideChoice,
  type OutsideValues,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsRecord, domain } from '../database/schema';
import { recordEvent } from '../events/events';
import { queueDomainReading, queueRecordsSave } from '../jobs/changeJobs';
import { noteChange, recordForMachines } from './changeRecords';
import { readOnlyTypes } from './domainPages';
import { changedOutside, machineNamePurpose } from './machineNames';
import { describeBeside, describeRecord, isAddressType, seenValuesOf, type ManagedRecord } from './planRecords';
import { linkToMachine, readAddresses } from './recordAddresses';
import { forgetForeignRecords } from './readDomains';
import { findTakeOverProblem } from './takeOver';
import { columnsOf, noLink, savedRecordOf, type SavedRecord } from './savedRecord';

const goneProblem = 'This record is not there any more. Load the page again';
export const emailProblem = 'A mistake in this record stops email. Confirm that you want to change it';

export const requestDomainReading = (database: Database): ChangeResult<{ jobId: string }> =>
  database.transaction((transaction) => ({ ok: true, jobId: queueDomainReading(transaction) }), {
    behavior: 'immediate',
  });

/** The one place that says which domains Fleet may change. Nothing at the provider changes. */
export function setDomainManaged(
  database: Database,
  { domainId, managed }: ManagedChange,
  actor: string,
): ChangeResult<{ jobId: string | null }> {
  return database.transaction(
    (transaction) => {
      // Its records are forgotten, so it counts as not read until the next reading.
      const [row] = transaction
        .update(domain)
        .set({ managed, ...(!managed && { lastSyncedAt: null }) })
        .where(eq(domain.id, domainId))
        .returning()
        .all();
      if (!row) return { ok: false, problem: 'This domain is not on the list any more' };
      const message = managed ? `Fleet manages ${row.name} now` : `Fleet does not manage ${row.name} any more`;
      recordEvent(transaction, { machineId: null, type: 'dns_changed', message, actor });
      if (managed) return { ok: true, jobId: queueDomainReading(transaction) };
      forgetForeignRecords(transaction, domainId);
      return { ok: true, jobId: null };
    },
    { behavior: 'immediate' },
  );
}

/** The rows with their domain. Undefined when one is gone, or when its domain is not managed. */
export function findManagedRows(database: Reader, recordIds: readonly string[]) {
  const rows = database
    .select({ record: dnsRecord, domain })
    .from(dnsRecord)
    .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
    .where(inArray(dnsRecord.id, [...recordIds]))
    .all();
  const [first] = rows;
  if (!first || rows.length < new Set(recordIds).size) return undefined;
  if (rows.some((row) => row.domain.id !== first.domain.id || !row.domain.managed)) return undefined;
  return { domain: first.domain, records: rows.map(({ record }) => record) };
}

/** The A and AAAA records of a name, whoever made them. */
const listPointing = (database: Reader, { domainId, name }: ManagedRecord) =>
  database
    .select()
    .from(dnsRecord)
    .where(and(eq(dnsRecord.domainId, domainId), eq(dnsRecord.name, name)))
    .all()
    .filter(({ type }) => isAddressType(type));

/** **Manage in Fleet**: from now on Fleet may change these records. They stay as they are. */
export function takeOverRecords(database: Database, recordIds: readonly string[], actor: string): ChangeResult {
  return database.transaction(
    (transaction) => {
      const found = findManagedRows(transaction, recordIds);
      if (!found) return { ok: false, problem: goneProblem };
      const { records, domain: row } = found;
      const [first] = records;
      if (records.some(({ owner }) => owner === 'fleet')) return { ok: false, problem: 'Fleet manages it already' };
      if (records.some(({ type }) => readOnlyTypes.includes(type))) {
        return { ok: false, problem: 'Fleet never changes the nameservers of a domain' };
      }
      const arePointing = records.every(({ type }) => isAddressType(type));
      if (records.length > 1 && (!arePointing || records.some(({ name }) => name !== first?.name))) {
        return { ok: false, problem: 'Only the A and AAAA records of one name belong together' };
      }
      const ofName = arePointing && first ? listPointing(transaction, first) : [];
      const problem = findTakeOverProblem(ofName);
      if (problem) return { ok: false, problem };
      // One that belongs to a name that Fleet manages already joins its entry.
      const groupId = arePointing ? (ofName.find(({ owner }) => owner === 'fleet')?.groupId ?? randomUUID()) : null;
      const links = linkToMachine(readAddresses(transaction), records, groupId);
      records.forEach((record, index) => {
        const link = links[index] ?? noLink;
        transaction
          .update(dnsRecord)
          .set({ ...link, owner: 'fleet' })
          .where(eq(dnsRecord.id, record.id))
          .run();
        const message = `Fleet manages ${describeRecord(row.name, record)} now`;
        recordForMachines(transaction, [link.machineId], message, actor);
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

/** What the owner chose for a record that somebody changed at the provider. Only `restore` changes anything there. */
export function settleOutsideChange(
  database: Database,
  { recordId, choice, seen: seenByOwner, isEmailConfirmed }: OutsideChoice,
  actor: string,
): ChangeResult<{ jobId: string | null }> {
  return database.transaction(
    (transaction) => {
      const found = findManagedRows(transaction, [recordId]);
      const [record] = found?.records ?? [];
      if (!found || !record) return { ok: false, problem: goneProblem };
      const { outside } = record;
      const present = outside?.state === 'changed' ? outside : null;
      const isAsSeen = outside && isDeepStrictEqual(present && seenValuesOf(found.domain.name, present), seenByOwner);
      if (!isAsSeen) return { ok: false, problem: 'It has changed again since you looked. Load the page again' };
      if (choice === 'keep') {
        keepOutside(transaction, record, { domainName: found.domain.name, actor });
        return { ok: true, jobId: null };
      }
      if (!isEmailConfirmed && [record, present].some((values) => values && isUsedForEmail(values)))
        return { ok: false, problem: emailProblem };
      const after = savedRecordOf(record);
      const seen: SavedRecord | null = present && { ...valuesOf(present), link: after.link };
      const jobId = queueRecordsSave(transaction, {
        saveId: randomUUID(),
        reason: 'Put back after a change outside Fleet',
        actor,
        // The TTL is not what the owner chose here.
        changes: [
          { domainId: found.domain.id, recordId, seen, saved: after, after: { ...after, ttl: seen?.ttl ?? after.ttl } },
        ],
      });
      return { ok: true, jobId };
    },
    { behavior: 'immediate' },
  );
}

const valuesOf = ({ type, name, content, ttl, prio }: OutsideValues): OutsideValues => ({
  type,
  name,
  content,
  ttl,
  prio,
});

function keepOutside(
  transaction: Transaction,
  record: ManagedRecord,
  { domainName, actor }: { domainName: string; actor: string },
) {
  const { outside } = record;
  const why = { reason: `${changedOutside}, and kept`, saveId: randomUUID() };
  const name = describeRecord(domainName, record);
  if (outside?.state !== 'changed') {
    noteChange(transaction, { record, after: null, actor, ...why });
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
    recordForMachines(transaction, [record.machineId], `${name}: kept as deleted`, actor);
    return;
  }
  const values = valuesOf(outside);
  // Fleet would put its own value back when the name of a machine is not left to the owner.
  const isMachineName = record.purpose === machineNamePurpose;
  // An alias that became an address is an entry of its own.
  const groupId = record.groupId ?? (isAddressType(values.type) ? randomUUID() : null);
  const [link = noLink] = isMachineName ? [] : linkToMachine(readAddresses(transaction), [values], groupId);
  const after: SavedRecord = { ...values, link };
  noteChange(transaction, { record, after, actor, ...why });
  transaction
    .update(dnsRecord)
    .set({ ...columnsOf(after), outside: null, ...(isMachineName && { owner: 'external' }) })
    .where(eq(dnsRecord.id, record.id))
    .run();
  const message = `${name}: kept ${describeBeside(domainName, values, record)}, which was set outside Fleet`;
  recordForMachines(transaction, [record.machineId, link.machineId], message, actor);
}
