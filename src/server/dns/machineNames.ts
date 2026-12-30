import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AddressFamily } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsChange, dnsRecord, domain, machine, machineAddress } from '../database/schema';
import { recordEvent } from '../events/events';
import {
  DnsProviderError,
  logProviderFailure,
  type DnsProvider,
  type DomainCheck,
  type DnsRecordValues,
  type PresentDnsRecord,
} from '../integrations/dnsProvider';
import { connectToPorkbun } from '../integrations/porkbun';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import { describeRecord, isSameRecord, planRecords, type ManagedRecord, type RecordChange } from './planRecords';

const recordTtlSeconds = 600;
/** Marks the records of this file in `dns_record.purpose`. */
const machineNamePurpose = 'machine_name';
const typeOfFamily = { ipv4: 'A', ipv6: 'AAAA' } as const satisfies Record<AddressFamily, string>;

/** Every text is a sentence for the owner. `lines` are what was done, and what there is to know. */
export type MachineNamesResult =
  | { status: 'succeeded'; lines: string[] }
  | { status: 'skipped'; note: string }
  | { status: 'failed'; problem: string; lines: string[] };

interface Request {
  machineId: string;
  actor: string;
  /** Stops between and during requests, by throwing. What was cut off is settled by the next call. */
  signal?: AbortSignal;
}

type Machine = typeof machine.$inferSelect;

const skipped = (note: string): MachineNamesResult => ({ status: 'skipped', note });
const failed = (problem: string, lines: string[] = []): MachineNamesResult => ({ status: 'failed', problem, lines });

/**
 * Why Fleet creates no names for this machine, as far as it is known before the machine was looked at, or null. Asks
 * nobody.
 */
export function findNamesSkip(database: Reader, settings: PorkbunSettings, machineId: string): string | null {
  const { FLEET_BASE_DOMAIN: baseDomain } = settings;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (target?.hosting === 'home') {
    return (
      'Machines at home get no names in public DNS. Use the Tailscale name' +
      (hasRecords(database, target) ? '. Names that Fleet created before are still there' : '')
    );
  }
  if (readPorkbunKeys(settings).state === 'missing') {
    return 'Porkbun is not set up, so Fleet creates no names. Enter its keys in Settings > Integrations';
  }
  if (!baseDomain) return 'Fleet does not know the domain of your machines, so it creates no names';
  const domainRow = database.select().from(domain).where(eq(domain.name, baseDomain)).get();
  return domainRow && !domainRow.managed ? `${baseDomain} is not managed by Fleet, so Fleet creates no names` : null;
}

/**
 * Gives a machine its names in DNS: A and AAAA for its name, and a CNAME for its identifier. Safe to call again. Reads
 * the present records first, and changes only those that Fleet made and nobody else changed. Never run two calls at
 * once.
 */
export async function publishMachineNames(
  database: Database,
  settings: PorkbunSettings,
  { machineId, actor, signal }: Request,
): Promise<MachineNamesResult> {
  const saved = readPorkbunKeys(settings);
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_PORKBUN_ADDRESS: address } = settings;
  const note = findNamesSkip(database, settings, machineId);
  if (note) return skipped(note);
  if (saved.state === 'missing' || !baseDomain) return failed('The settings for names in DNS were just removed');
  if (saved.state === 'unreadable') {
    return failed('The keys of Porkbun cannot be opened. Enter them again in Settings > Integrations');
  }

  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target?.name) return failed('This machine has no name yet, or no longer exists');
  const names = findWantedRecords(database, target, target.name, baseDomain);
  if (names.wanted.length === 0 && names.untouchedTypes.length === 0 && !hasRecords(database, target)) {
    return skipped('This machine has no public address, so Fleet creates no names');
  }

  const lines: string[] = [];
  try {
    const provider = connectToPorkbun({ address, keys: saved.keys, signal });
    const present = await provider.list(baseDomain);
    const { id: domainId, nameserversOk } = findOrAddBaseDomain(database, baseDomain, provider.key);
    const zone: Zone = { database, provider, domainId, domainName: baseDomain, target, actor, lines };
    updateFromProvider(zone, present);

    const managed = listManaged(database, target, domainId);
    const plan = planRecords({ domain: baseDomain, managed, present, ...names });
    lines.push(...plan.notes);
    if (plan.conflicts.length > 0) return failed(plan.conflicts.join('. '), lines);
    for (const { record, after } of plan.alreadyRight) {
      noteOutsideChange(zone, record, after);
    }
    if (plan.changes.length > 0 && !nameserversOk) await checkBeforeFirstChange(zone);

    const groupId = managed.find((record) => record.groupId)?.groupId ?? randomUUID();
    for (const change of plan.changes) {
      await makeChange(zone, change, groupId);
    }
    return { status: 'succeeded', lines: [...new Set(lines)] };
  } catch (error) {
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('Names in DNS could not be updated', error);
    return failed(error.message, lines);
  }
}

/** What a call works with. */
interface Zone {
  database: Database;
  provider: DnsProvider;
  domainId: string;
  domainName: string;
  target: Machine;
  actor: string;
  lines: string[];
}

/** From the primary public addresses. One that is missing from the machine makes no new record and removes none. */
function findWantedRecords(database: Reader, target: Machine, name: string, baseDomain: string) {
  const addresses = database
    .select({ content: machineAddress.address, family: machineAddress.family, status: machineAddress.status })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, target.id),
        eq(machineAddress.scope, 'public'),
        eq(machineAddress.isPrimary, true),
      ),
    )
    .orderBy(machineAddress.family)
    .all();
  const wanted: DnsRecordValues[] = addresses
    .filter(({ status }) => status === 'active')
    .map(({ family, content }) => ({ type: typeOfFamily[family], name, content }));
  if (wanted.length > 0 && target.identifier) {
    wanted.push({ type: 'CNAME', name: target.identifier, content: `${name}.${baseDomain}` });
  }
  const untouchedTypes: string[] = addresses
    .filter(({ status }) => status === 'missing')
    .map(({ family }) => typeOfFamily[family]);
  // Without any address in use, the second name stays together with the first one.
  if (wanted.length === 0 && untouchedTypes.length > 0) untouchedTypes.push('CNAME');
  return { wanted, untouchedTypes };
}

const isOfMachine = (target: Machine) =>
  and(eq(dnsRecord.machineId, target.id), eq(dnsRecord.owner, 'fleet'), eq(dnsRecord.purpose, machineNamePurpose));

const hasRecords = (database: Reader, target: Machine) =>
  Boolean(database.select({ id: dnsRecord.id }).from(dnsRecord).where(isOfMachine(target)).get());

const listManaged = (database: Reader, target: Machine, domainId: string): ManagedRecord[] =>
  database
    .select()
    .from(dnsRecord)
    .where(and(isOfMachine(target), eq(dnsRecord.domainId, domainId)))
    .all();

/** Adds the domain of the settings when it is new. It is managed, because the installer asked the owner for it. */
const findOrAddBaseDomain = (database: Database, name: string, provider: string) =>
  database.transaction(
    (transaction) => {
      const known = transaction.select().from(domain).where(eq(domain.name, name)).get();
      if (known?.isBase) return known;
      transaction.update(domain).set({ isBase: false }).where(eq(domain.isBase, true)).run();
      if (known) {
        return transaction.update(domain).set({ isBase: true }).where(eq(domain.id, known.id)).returning().get();
      }
      return transaction.insert(domain).values({ name, provider, isBase: true, managed: true }).returning().get();
    },
    { behavior: 'immediate' },
  );

/** Settles what an earlier call left open, then notes what is at the provider now. */
function updateFromProvider(zone: Zone, present: PresentDnsRecord[]) {
  const { database, domainId, target, lines, domainName } = zone;
  const now = new Date();
  database.transaction(
    (transaction) => {
      settleUnfinishedChanges(transaction, zone, present);
      for (const record of listManaged(transaction, target, domainId)) {
        const found = present.find(({ externalId }) => externalId === record.externalId);
        if (found) {
          // The TTL is the owner's to change at the provider. It is not a reason to stop.
          transaction
            .update(dnsRecord)
            .set({ ttl: found.ttl, lastSyncedAt: now })
            .where(eq(dnsRecord.id, record.id))
            .run();
        } else {
          transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
          const message = `${describeRecord(domainName, record)} was deleted outside Fleet`;
          recordEvent(transaction, { machineId: target.id, type: 'dns_changed', message, actor: zone.provider.key });
          lines.push(message);
        }
      }
      transaction.update(domain).set({ lastSyncedAt: now }).where(eq(domain.id, domainId)).run();
    },
    { behavior: 'immediate' },
  );
}

const recordValuesSchema = z.object({ type: z.string(), name: z.string(), content: z.string() });

/** A change that was cut off after it was sent. Only the provider's records say whether it was made. */
function settleUnfinishedChanges(transaction: Transaction, zone: Zone, present: PresentDnsRecord[]) {
  const unfinished = transaction
    .select({ change: dnsChange, record: dnsRecord })
    .from(dnsChange)
    .innerJoin(dnsRecord, eq(dnsChange.dnsRecordId, dnsRecord.id))
    .where(and(eq(dnsChange.result, 'pending'), eq(dnsChange.domainId, zone.domainId), isOfMachine(zone.target)))
    .all();
  for (const { change, record } of unfinished) {
    const after = change.after === null ? null : recordValuesSchema.parse(change.after);
    const found = present.find((candidate) =>
      record.externalId === null ? candidate.note === noteOf(record) : candidate.externalId === record.externalId,
    );
    const wasMade = after === null ? !found : found !== undefined && isSameRecord(found, after);
    if (wasMade) {
      finishChange(transaction, zone, {
        changeId: change.id,
        record,
        after,
        externalId: found?.externalId ?? record.externalId,
        actor: change.actor,
      });
    } else {
      undoChange(transaction, change.id, record);
    }
  }
}

/** Follows a change that somebody else made. It is in the history like one of Fleet's own. */
function noteOutsideChange(zone: Zone, record: ManagedRecord, after: DnsRecordValues) {
  const { database, domainId, domainName, target, provider, lines } = zone;
  const message = `${describeRecord(domainName, after)} was already changed to ${after.content} outside Fleet`;
  database.transaction((transaction) => {
    transaction.update(dnsRecord).set(valuesOf(after)).where(eq(dnsRecord.id, record.id)).run();
    transaction
      .insert(dnsChange)
      .values({
        dnsRecordId: record.id,
        domainId,
        before: valuesOf(record),
        after: valuesOf(after),
        reason: 'Changed outside Fleet',
        actor: provider.key,
        changedAt: new Date(),
        result: 'succeeded',
      })
      .run();
    recordEvent(transaction, { machineId: target.id, type: 'dns_changed', message, actor: provider.key });
  });
  lines.push(message);
}

/** Finds out whether changes to the domain have an effect. Neither a problem nor a failed check stops Fleet. */
async function checkBeforeFirstChange({ database, provider, domainId, domainName, lines }: Zone) {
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
    lines.push(`${domainName} does not use the nameservers of Porkbun, so these names have no effect yet`);
  }
  lines.push(...problems.map((problem) => `Porkbun reports a problem with ${domainName}: ${problem}`));
}

/** Notes the change first, so that one that is cut off is not forgotten. */
async function makeChange(zone: Zone, change: RecordChange, groupId: string) {
  const { database, provider, domainName } = zone;
  const { changeId, record } = beginChange(zone, change, groupId);
  const after = change.action === 'delete' ? null : change.after;
  let { externalId } = record;
  let warnings: string[];
  try {
    if (change.action === 'create') {
      ({ externalId, warnings } = await provider.create(domainName, {
        ...change.after,
        ttl: record.ttl,
        note: noteOf(record),
      }));
    } else if (change.action === 'edit') {
      ({ warnings } = await provider.edit(domainName, savedIdOf(record), change.after));
    } else {
      ({ warnings } = await provider.delete(domainName, savedIdOf(record)));
    }
  } catch (error) {
    if (error instanceof DnsProviderError && error.wasRefused) {
      database.transaction((transaction) => undoChange(transaction, changeId, record));
    }
    throw error;
  }
  database.transaction((transaction) =>
    finishChange(transaction, zone, { changeId, record, after, externalId, actor: zone.actor }),
  );
  zone.lines.push(...warnings);
}

function savedIdOf({ externalId }: ManagedRecord): string {
  if (externalId === null) throw new Error('A DNS record without an ID was not settled');
  return externalId;
}

/** Kept with the record at the provider, so that Fleet knows it again when the answer with its ID was lost. */
const noteOf = ({ id }: ManagedRecord) => `Created by Fleet (${id})`;

const valuesOf = ({ type, name, content }: DnsRecordValues) => ({ type, name, content });

const beginChange = ({ database, domainId, target, actor }: Zone, change: RecordChange, groupId: string) =>
  database.transaction(
    (transaction) => {
      const record =
        change.action === 'create'
          ? transaction
              .insert(dnsRecord)
              .values({
                ...valuesOf(change.after),
                domainId,
                ttl: recordTtlSeconds,
                owner: 'fleet',
                machineId: target.id,
                addressMode: 'primary',
                groupId: change.after.type === 'CNAME' ? null : groupId,
                reach: 'internet',
                purpose: machineNamePurpose,
              })
              .returning()
              .get()
          : change.record;
      const { id: changeId } = transaction
        .insert(dnsChange)
        .values({
          dnsRecordId: record.id,
          domainId,
          before: change.action === 'create' ? null : valuesOf(change.record),
          after: change.action === 'delete' ? null : valuesOf(change.after),
          reason: `Names of ${target.name ?? 'a machine'}`,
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

interface FinishedChange {
  changeId: string;
  /** As it was before the change. */
  record: ManagedRecord;
  after: DnsRecordValues | null;
  externalId: string | null;
  actor: string;
}

function finishChange(transaction: Transaction, zone: Zone, finished: FinishedChange) {
  const { changeId, record, after, externalId, actor } = finished;
  transaction.update(dnsChange).set({ result: 'succeeded' }).where(eq(dnsChange.id, changeId)).run();
  if (after) {
    transaction
      .update(dnsRecord)
      .set({ ...valuesOf(after), externalId, lastSyncedAt: new Date() })
      .where(eq(dnsRecord.id, record.id))
      .run();
  } else {
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
  }
  const before = record.externalId === null ? 'none' : record.content;
  const message = `${describeRecord(zone.domainName, after ?? record)}: ${before} → ${after?.content ?? 'none'}`;
  recordEvent(transaction, { machineId: zone.target.id, type: 'dns_changed', message, actor });
  zone.lines.push(message);
}

function undoChange(transaction: Transaction, changeId: string, record: ManagedRecord) {
  transaction.update(dnsChange).set({ result: 'failed' }).where(eq(dnsChange.id, changeId)).run();
  if (record.externalId === null) transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
}
