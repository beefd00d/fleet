import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import type { Database, Reader } from '../database/connection';
import { dnsChange, dnsRecord, domain } from '../database/schema';
import { DnsProviderError, logProviderFailure, type PresentDnsRecord } from '../integrations/dnsProvider';
import { connectToPorkbun } from '../integrations/porkbun';
import { normalizeAddress } from '../machines/addressScope';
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
import { findAliasLoop, findConflict } from './findConflict';
import { beginAfterEarlier, listChangesThatCount } from './laterDecisions';
import {
  describeRecord,
  describeValue,
  findCurrentRecords,
  isAddressType,
  isSameName,
  isUnchanged,
  wholeName,
  type ManagedRecord,
} from './planRecords';
import type { PlannedChange, RecordsSave } from './recordsSave';
import { findWantedAddress, readAddresses } from './recordAddresses';
import { listSiblingsOf } from './siblings';
import { columnsOf, savedRecordOf, savedRecordSchema, type SavedRecord } from './savedRecord';

type Decision =
  | { state: 'make' }
  /** The provider has it already, such as after a job that was cut off. Only Fleet's own copy can be behind. */
  | { state: 'done' }
  | { state: 'problem'; problem: string };

/**
 * Makes the changes of one save at the provider. Safe to call again. Changes nothing at all when one of the records is not
 * what the owner saw, and looks again right before each change. Leaves out what a later save decides about again, and then
 * gives a sentence about that. The same goes for a new address of a machine that is not the right one any more. Never run two calls at once. Throws a `DnsProviderError` when the provider refuses or
 * is away, and `RecordsChanged` with what is in the way.
 */
export async function applyChanges(
  database: Database,
  settings: PorkbunSettings,
  save: RecordsSave,
  { say, signal }: { say: (line: string) => void; signal: AbortSignal },
): Promise<string | null> {
  const { saveId, reason, actor, coversNames = false, followsAddresses = false } = save;
  const keys = readPorkbunKeys(settings);
  if (keys.state !== 'set') {
    throw new RecordsChanged('The Porkbun API keys are missing. Enter them in Settings > Integrations');
  }
  const provider = connectToPorkbun({ address: settings.FLEET_PORKBUN_ADDRESS, keys: keys.keys, signal });
  let { changes } = save;
  const reasonsLeftOut = new Set<string>();

  const requireWholeNames = (reader: Reader) => {
    if (coversNames && listSiblingsOf(reader, changes).length > 0) {
      throw new RecordsChanged('Another record for this name was added after this job was queued');
    }
  };

  /** The machine can have got another main address again since the owner chose to follow it. */
  const hasOldAddress = (reader: Reader, { after }: PlannedChange) => {
    if (!followsAddresses || !after?.link) return false;
    const wanted = findWantedAddress(readAddresses(reader), { type: after.type, ...after.link });
    return wanted !== normalizeAddress(after.content);
  };

  try {
    const zones = [...new Set(changes.map(({ domainId }) => domainId))].map((domainId): Zone => {
      const { name: domainName } = requireManaged(database, domainId);
      return { database, provider, domainId, domainName, actor, saveId, say };
    });
    const presentIn = new Map<Zone, PresentDnsRecord[]>();
    for (const zone of zones) {
      const present = await provider.list(zone.domainName);
      settleUnfinished(zone, present);
      presentIn.set(zone, present);
    }
    const counting = listChangesThatCount(database, save);
    if (counting.length < changes.length) reasonsLeftOut.add(replacedNote);
    const wanted = counting.filter((change) => !hasOldAddress(database, change));
    if (wanted.length < counting.length) reasonsLeftOut.add(oldAddressNote);
    changes = sortChanges(
      wanted.map((change) => beginAfterEarlier(database, save, { change, row: findRow(database, change) })),
    );
    const ofZone = ({ domainId }: Zone) => changes.filter((change) => change.domainId === domainId);
    const problems = zones.flatMap((zone) =>
      ofZone(zone).flatMap((change) => {
        const present = presentIn.get(zone) ?? [];
        const decision = decide(zone, change, { present, ofZone: ofZone(zone) });
        return decision.state === 'problem' ? decision.problem : [];
      }),
    );
    requireWholeNames(database);
    // One record can be in the way of both the A and the AAAA record.
    if (problems.length > 0) throw new RecordsChanged([...new Set(problems)].join('. '));
    for (const zone of zones) {
      if (!requireManaged(database, zone.domainId).nameserversOk) await checkBeforeFirstChange(zone);
      for (const change of ofZone(zone)) {
        // The owner can decide again at any moment, also while Porkbun is asked what is there.
        const requireCurrent = (reader: Reader) => {
          if (!listChangesThatCount(reader, { ...save, changes }).includes(change)) throw new LeftOut(replacedNote);
          if (hasOldAddress(reader, change)) throw new LeftOut(oldAddressNote);
          requireWholeNames(reader);
        };
        try {
          requireCurrent(database);
          await applyChange({ ...zone, requireCurrent }, change, { ofZone: ofZone(zone), why: { reason, saveId } });
        } catch (error) {
          if (!(error instanceof LeftOut)) throw error;
          reasonsLeftOut.add(error.message);
        }
      }
    }
    if (reasonsLeftOut.size === 0) return null;
    return `${[...reasonsLeftOut].join('. ')}. ${describeProgress(database, save)}`;
  } catch (error) {
    if (error instanceof DnsProviderError) {
      logProviderFailure('The DNS records could not be changed', error);
      if (!hasMadeOrSent(database, saveId)) throw error;
      throw new DnsProviderError(`${error.message}. ${describeProgress(database, save)}`, error);
    }
    if (error instanceof RecordsChanged) {
      throw new RecordsChanged(`${error.message}. ${describeProgress(database, save)}`);
    }
    throw error;
  }
}

const replacedNote = 'You changed this again later, so this job changes nothing more there';

const oldAddressNote =
  'The address that this job was going to set is no longer the right one for the record, so this job changes nothing more there';

/** One change is not made any more, and the others are. The message is for the owner. */
class LeftOut extends Error {}

const hasMadeOrSent = (database: Reader, saveId: string) =>
  readHistoryOf(database, saveId).some(({ result }) => result !== 'failed');

const readHistoryOf = (database: Reader, saveId: string) =>
  database.select().from(dnsChange).where(eq(dnsChange.saveId, saveId)).orderBy(dnsChange.changedAt).all();

/** What a job has changed when it stops. It can have been cut off before, and then gone on. */
function describeProgress(database: Reader, { saveId, changes }: RecordsSave): string {
  const history = readHistoryOf(database, saveId);
  const isOf = (record: unknown, planned: SavedRecord | null) =>
    planned !== null && record !== null && isSameName(savedRecordSchema.parse(record), planned);
  const has = (wanted: 'succeeded' | 'pending', { recordId, saved, after: planned }: PlannedChange) =>
    history.some(({ dnsRecordId, before, after, result }) => {
      if (result !== wanted) return false;
      // The history of a deleted record points at no row.
      return dnsRecordId === null ? isOf(before, saved) || isOf(after, planned) : dnsRecordId === recordId;
    });
  const describe = ({ domainId, saved, after }: PlannedChange) => {
    const record = after ?? saved;
    const name = database.select().from(domain).where(eq(domain.id, domainId)).get()?.name ?? '';
    return record ? describeRecord(name, record) : '';
  };
  const wanted = changes.filter(({ saved, after }) => !isDeepStrictEqual(saved, after));
  const unknown = wanted.filter((change) => has('pending', change));
  const done = wanted.filter((change) => !unknown.includes(change) && has('succeeded', change));
  const left = wanted.filter((change) => !unknown.includes(change) && !done.includes(change));
  if (done.length + unknown.length === 0) return 'Nothing was changed';
  const changed = done.map((change) => {
    const value = change.after ? `changed to ${describeValue(change.after)}` : 'deleted';
    return `${describe(change)} was ${value}`;
  });
  return [
    ...(changed.length > 0 ? [`Already done by this job: ${changed.join(', ')}`] : []),
    ...(left.length > 0 ? [`Not changed: ${left.map(describe).join(', ')}`] : []),
    ...(unknown.length > 0
      ? [`Result unknown, because Porkbun did not respond: ${unknown.map(describe).join(', ')}`]
      : []),
  ].join('. ');
}

/** A name must never be without a record in between, so deleting comes last. */
const sortChanges = (changes: PlannedChange[]) => {
  const order = ({ seen, after }: PlannedChange) => (after === null ? 2 : seen === null ? 1 : 0);
  return changes.toSorted((first, second) => order(first) - order(second));
};

function requireManaged(database: Reader, domainId: string) {
  const row = database.select().from(domain).where(eq(domain.id, domainId)).get();
  if (!row?.managed) {
    throw new RecordsChanged(`${row?.name ?? 'This domain'} is no longer managed by Fleet`);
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
        : `You made a different choice about ${about} after this job was queued`;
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
    const conflict =
      findConflict(domainName, after, others) ??
      findAliasLoop(database, { domainName, record: after, exceptIds: [change.recordId] });
    if (conflict) return { state: 'problem', problem: conflict };
    const rival = row ? undefined : findRival(database, after, presentOthers);
    if (rival) {
      return { state: 'problem', problem: `${wholeName(domainName, after)} already points at ${rival.content}` };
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
    if (shown) say(`${describeRecord(domainName, shown)} was already correct`);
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
  if (!isUnchanged(found, row)) say(`Porkbun saved ${describeRecord(domainName, row)} as ${found.content}`);
  database.update(dnsRecord).set({ content: found.content }).where(eq(dnsRecord.id, row.id)).run();
}
