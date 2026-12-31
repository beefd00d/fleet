import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { idSchema } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { dnsRecord, domain } from '../database/schema';
import { DnsProviderError, logProviderFailure, type PresentDnsRecord } from '../integrations/dnsProvider';
import { connectToPorkbun } from '../integrations/porkbun';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import {
  checkBeforeFirstChange,
  keepValidLink,
  listUnfinishedChanges,
  makeChange,
  noteChange,
  RecordsChanged,
  settleChanges,
  type Zone,
} from './changeRecords';
import { findConflict } from './findConflict';
import {
  describeRecord,
  describeValue,
  findCurrentRecords,
  isAddressType,
  isUnchanged,
  wholeName,
  type ManagedRecord,
} from './planRecords';
import { listSiblingsOf } from './siblings';
import { columnsOf, savedRecordOf, savedRecordSchema, type SavedRecord } from './savedRecord';

/** One record that a job changes. It is decided before the job is queued, from what the owner saw. */
const plannedChangeSchema = z.object({
  domainId: idSchema,
  /** The row in `dns_record`. A new record has its ID already, so that a job that runs again knows it. */
  recordId: idSchema,
  /** What was at the provider when the owner decided. Null when there was no such record. */
  seen: savedRecordSchema.nullable(),
  /** What Fleet had saved then. Another decision about the record in between ends this one. Null without a row. */
  saved: savedRecordSchema.nullable(),
  /** The record was not managed by Fleet then. Only deleting it is possible. */
  isForeign: z.boolean().optional(),
  /** Null to delete it. */
  after: savedRecordSchema.nullable(),
});
export type PlannedChange = z.infer<typeof plannedChangeSchema>;

/** Everything that the owner saved at once. It is undone at once too. */
export const recordsSaveSchema = z.object({
  saveId: idSchema,
  reason: z.string(),
  actor: z.string(),
  changes: z.array(plannedChangeSchema),
  /** It has every A and AAAA record of its names. One that was added since makes it out of date. */
  coversNames: z.boolean().optional(),
  /** The save that this one puts back. */
  undoes: idSchema.optional(),
});
export type RecordsSave = z.infer<typeof recordsSaveSchema>;

type Decision =
  | { state: 'make' }
  /** The provider has it already, such as after a job that was cut off. Only Fleet's own copy can be behind. */
  | { state: 'done' }
  | { state: 'problem'; problem: string };

interface OpenZone {
  zone: Zone;
  changes: PlannedChange[];
}

/**
 * Makes the changes of one save at the provider. Safe to call again. Changes nothing at all when one of the records is not
 * what the owner saw, and looks again right before each change. Never run two calls at once. Throws a `DnsProviderError`
 * when the provider refuses or is away, and `RecordsChanged` with what is in the way.
 */
export async function applyChanges(
  database: Database,
  settings: PorkbunSettings,
  { saveId, reason, actor, changes, coversNames = false }: RecordsSave,
  { say, signal }: { say: (line: string) => void; signal: AbortSignal },
): Promise<void> {
  const saved = readPorkbunKeys(settings);
  if (saved.state !== 'set') {
    throw new RecordsChanged('The keys of Porkbun are missing. Enter them in Settings > Integrations');
  }
  const provider = connectToPorkbun({ address: settings.FLEET_PORKBUN_ADDRESS, keys: saved.keys, signal });
  const zones: OpenZone[] = [...new Set(changes.map(({ domainId }) => domainId))].map((domainId) => {
    const { name: domainName } = requireManaged(database, domainId);
    return {
      zone: { database, provider, domainId, domainName, actor, saveId, say },
      changes: sortChanges(changes.filter((change) => change.domainId === domainId)),
    };
  });

  const requireWholeNames = () => {
    if (coversNames && listSiblingsOf(database, changes).length > 0) {
      throw new RecordsChanged(
        'Another record of this name was added after this job was queued. Nothing more was changed',
      );
    }
  };

  try {
    const problems: string[] = [];
    for (const { zone, changes: ofZone } of zones) {
      const present = await provider.list(zone.domainName);
      settleUnfinished(zone, present);
      for (const change of ofZone) {
        const decision = decide(zone, change, { present, ofZone });
        if (decision.state === 'problem') problems.push(decision.problem);
      }
    }
    requireWholeNames();
    if (problems.length > 0) throw new RecordsChanged(`${problems.join('. ')}. Nothing was changed`);
    for (const { zone, changes: ofZone } of zones) {
      if (!requireManaged(database, zone.domainId).nameserversOk) await checkBeforeFirstChange(zone);
      for (const change of ofZone) {
        requireWholeNames();
        await applyChange(zone, change, { ofZone, why: { reason, saveId } });
      }
    }
  } catch (error) {
    if (error instanceof DnsProviderError) logProviderFailure('Records in DNS could not be changed', error);
    throw error;
  }
}

/** A name must never be without a record in between, so deleting comes last. */
const sortChanges = (changes: PlannedChange[]) => {
  const order = ({ seen, after }: PlannedChange) => (after === null ? 2 : seen === null ? 1 : 0);
  return changes.toSorted((first, second) => order(first) - order(second));
};

function requireManaged(database: Reader, domainId: string) {
  const row = database.select().from(domain).where(eq(domain.id, domainId)).get();
  if (!row?.managed) {
    throw new RecordsChanged(`${row?.name ?? 'This domain'} is not managed by Fleet any more, so nothing was changed`);
  }
  return row;
}

/** What an earlier job sent, and never saw the answer of. */
export function settleUnfinished(zone: Zone, present: readonly PresentDnsRecord[]) {
  const unfinished = listUnfinishedChanges(zone.database, zone.domainId);
  if (unfinished.length === 0) return;
  const { settled } = findCurrentRecords([], unfinished, present);
  zone.database.transaction((transaction) => settleChanges(transaction, zone, settled), { behavior: 'immediate' });
}

const findRow = (database: Reader, { recordId, domainId }: PlannedChange): ManagedRecord | undefined =>
  database
    .select()
    .from(dnsRecord)
    .where(and(eq(dnsRecord.id, recordId), eq(dnsRecord.domainId, domainId)))
    .get();

const findPresent = (present: readonly PresentDnsRecord[], row: ManagedRecord | undefined) =>
  row?.externalId ? present.find(({ externalId }) => externalId === row.externalId) : undefined;

/** Whether the provider has just what a change asks for. A TTL counts only when it is part of the change. */
const isMade = (found: PresentDnsRecord, seen: SavedRecord | null, after: SavedRecord) =>
  isUnchanged(found, after) && (seen === null || seen.ttl === after.ttl || found.ttl === after.ttl);

/** An address of the same name that somebody added on its own. Together they would send visitors to two machines. */
function findRival(database: Reader, { type, name, link }: SavedRecord, present: readonly PresentDnsRecord[]) {
  if (!isAddressType(type)) return undefined;
  return present.find((other) => {
    if (!isAddressType(other.type) || other.name !== name) return false;
    const row = database.select().from(dnsRecord).where(eq(dnsRecord.externalId, other.externalId)).get();
    return !row?.groupId || row.groupId !== link?.groupId;
  });
}

function decide(
  { database, domainName }: Zone,
  change: PlannedChange,
  { present, ofZone }: { present: readonly PresentDnsRecord[]; ofZone: readonly PlannedChange[] },
): Decision {
  const { seen, saved, after } = change;
  const row = findRow(database, change);
  const found = findPresent(present, row);
  const isDecidedAgain =
    saved !== null && (row ? !isUnchanged(row, saved) && !(after && isUnchanged(row, after)) : after !== null);
  if (saved && (isDecidedAgain || (row?.owner === 'fleet' && change.isForeign))) {
    const about = describeRecord(domainName, saved);
    // A record that Fleet does not manage follows Porkbun, so another value is no decision of the owner.
    const problem =
      change.isForeign && row?.owner === 'external'
        ? `${about} was changed outside Fleet after this job was queued`
        : `You decided something else about ${about} after this job was queued`;
    return { state: 'problem', problem };
  }
  // Deleting is all that the owner can do with a record that Fleet does not manage.
  if (row && row.owner !== 'fleet' && !(change.isForeign && after === null)) {
    return { state: 'problem', problem: `${describeRecord(domainName, row)} is not managed by Fleet` };
  }
  if (after === null) {
    if (!row || !found) return { state: 'done' };
  } else {
    if (found && isMade(found, seen, after)) return { state: 'done' };
    // Records that this save changes or deletes are judged by what they will be.
    const own = new Set(ofZone.flatMap((other) => findRow(database, other)?.externalId ?? []));
    const presentOthers = present.filter(({ externalId }) => !own.has(externalId));
    const others = [
      ...presentOthers,
      ...ofZone.flatMap((other) => (other !== change && other.after ? [other.after] : [])),
    ];
    const conflict = findConflict(domainName, after, others);
    if (conflict) return { state: 'problem', problem: conflict };
    const rival = row ? undefined : findRival(database, after, presentOthers);
    if (rival) {
      return { state: 'problem', problem: `${wholeName(domainName, after)} points at ${rival.content} already` };
    }
  }
  if (seen === null) {
    // A row that is there already belongs to a record that was deleted at the provider, and is made again.
    return found ? { state: 'problem', problem: describeDifference(domainName, null, found) } : { state: 'make' };
  }
  if (!found) {
    return { state: 'problem', problem: `${describeRecord(domainName, seen)} was deleted outside Fleet` };
  }
  if (!isUnchanged(found, seen)) {
    return { state: 'problem', problem: describeDifference(domainName, seen, found) };
  }
  if (after && after.ttl !== seen.ttl && found.ttl !== seen.ttl) {
    const about = describeRecord(domainName, seen);
    const problem = `The TTL of ${about} was changed outside Fleet: it was ${seen.ttl}, and now it is ${found.ttl}`;
    return { state: 'problem', problem };
  }
  return { state: 'make' };
}

const describeDifference = (domainName: string, seen: SavedRecord | null, found: PresentDnsRecord) =>
  `${describeRecord(domainName, seen ?? found)} was changed outside Fleet: it was ${seen ? describeValue(seen) : 'deleted'}, ` +
  `and now it is ${describeRecord(domainName, found)} with the value ${describeValue(found)}`;

async function applyChange(
  zone: Zone,
  change: PlannedChange,
  { ofZone, why }: { ofZone: readonly PlannedChange[]; why: { reason: string; saveId: string } },
) {
  const { database, provider, domainName, say } = zone;
  const present = await provider.list(domainName);
  requireManaged(database, zone.domainId);
  const decision = decide(zone, change, { present, ofZone });
  if (decision.state === 'problem') throw new RecordsChanged(decision.problem);
  const row = findRow(database, change);
  const { recordId, seen } = change;
  // The TTL can have been read again since the owner decided. Only one that the owner changed is sent.
  const after = row && seen && change.after?.ttl === seen.ttl ? { ...change.after, ttl: row.ttl } : change.after;
  if (decision.state === 'done') {
    if (row) followProvider(zone, { row, after, why });
    const shown = after ?? seen;
    if (shown) say(`${describeRecord(domainName, shown)} was right already`);
    return;
  }
  if (after === null) {
    if (row) await makeChange(zone, { action: 'delete', record: row }, why);
    return;
  }
  if (seen === null || !row) await makeChange(zone, { action: 'create', recordId, after }, why);
  else await makeChange(zone, { action: 'edit', record: row, after }, why);
  if (!isAddressType(after.type)) await takeOverSpelling(zone, change);
}

/** Saves what the provider has already, and what only Fleet knows, such as the machine. */
function followProvider(
  { database, actor }: Zone,
  { row, after, why }: { row: ManagedRecord; after: SavedRecord | null; why: { reason: string; saveId: string } },
) {
  if (after && !row.outside && isDeepStrictEqual(savedRecordOf(row), after)) return;
  database.transaction(
    (transaction) => {
      noteChange(transaction, { record: row, after, actor, ...why });
      if (after) {
        transaction
          .update(dnsRecord)
          .set({ ...columnsOf(keepValidLink(transaction, after)), outside: null })
          .where(eq(dnsRecord.id, row.id))
          .run();
      } else {
        transaction.delete(dnsRecord).where(eq(dnsRecord.id, row.id)).run();
      }
    },
    { behavior: 'immediate' },
  );
}

/** Keeps a text as the provider writes it, so that the next reading does not take the spelling for a change. */
async function takeOverSpelling({ database, provider, domainName, say }: Zone, change: PlannedChange) {
  const row = findRow(database, change);
  const found = findPresent(await provider.list(domainName), row);
  if (!row || !found || found.content === row.content) return;
  if (!isUnchanged(found, row)) say(`Porkbun keeps ${describeRecord(domainName, row)} as ${found.content}`);
  database.update(dnsRecord).set({ content: found.content }).where(eq(dnsRecord.id, row.id)).run();
}
