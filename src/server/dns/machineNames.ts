import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { findNamesExclusion, type AddressFamily, type NamesPreview, type PorkbunKeys } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsRecord, domain, machine, machineAddress } from '../database/schema';
import {
  DnsProviderError,
  logProviderFailure,
  type DnsRecordValues,
  type PresentDnsRecord,
} from '../integrations/dnsProvider';
import { connectToPorkbun } from '../integrations/porkbun';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import {
  checkBeforeFirstChange,
  listUnfinishedChanges,
  makeChange,
  noteChange,
  RecordsChanged,
  recordForMachines,
  settleChanges,
  type Zone,
  type ZoneChange,
} from './changeRecords';
import {
  describeRecord,
  findCurrentRecords,
  planRecords,
  wholeName,
  type CurrentRecords,
  type ManagedRecord,
  type RecordChange,
  type RecordPlan,
} from './planRecords';
import { columnsOf, noLink, recordTtlSeconds, savedRecordOf } from './savedRecord';

/** Marks the records of this file in `dns_record.purpose`. */
export const machineNamePurpose = 'machine_name';
/** The owner waits for the preview. The job has the longer limits of the client. */
const previewLimitMilliseconds = 8000;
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

export const changedOutside = 'Changed outside Fleet';
const noNameProblem = 'This machine has no name yet, or no longer exists';
const skipped = (note: string) => ({ status: 'skipped', note }) as const;
const failed = (problem: string, lines: string[] = []) => ({ status: 'failed', problem, lines }) as const;

/**
 * Why Fleet creates no names for this machine, as far as it is known before the machine was looked at, or null. Asks
 * nobody.
 */
export function findNamesSkip(database: Reader, settings: PorkbunSettings, machineId: string): string | null {
  const target = findMachine(database, machineId);
  const reason = findSkipReason(database, settings, target);
  return reason && target && hasRecords(database, target)
    ? `${reason}. Names that Fleet created before are still there`
    : reason;
}

function findSkipReason(database: Reader, settings: PorkbunSettings, target: Machine | undefined): string | null {
  const { FLEET_BASE_DOMAIN: baseDomain } = settings;
  const exclusion = target && findNamesExclusion(target);
  if (exclusion) return exclusion;
  if (readPorkbunKeys(settings).state === 'missing') {
    return 'Porkbun is not set up, so Fleet creates no names. Enter its keys in Settings > Integrations';
  }
  if (!baseDomain) return 'Fleet does not know the domain of your machines, so it creates no names';
  const domainRow = findDomain(database, baseDomain);
  return domainRow && !domainRow.managed ? `${baseDomain} is not managed by Fleet, so Fleet creates no names` : null;
}

/** Whether the names in DNS have to follow when the machine gets another identifier. A setup makes the first ones. */
export function keepsNames(database: Reader, settings: PorkbunSettings, machineId: string): boolean {
  const target = findMachine(database, machineId);
  return Boolean(target && hasRecords(database, target)) && findNamesSkip(database, settings, machineId) === null;
}

interface NamesAccess {
  status: 'ready';
  address: string;
  keys: PorkbunKeys;
  baseDomain: string;
}

/** Everything that has to be right before the provider is asked. */
function prepareNames(
  database: Reader,
  settings: PorkbunSettings,
  machineId: string,
): NamesAccess | Exclude<MachineNamesResult, { status: 'succeeded' }> {
  const saved = readPorkbunKeys(settings);
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_PORKBUN_ADDRESS: address } = settings;
  const note = findNamesSkip(database, settings, machineId);
  if (note) return skipped(note);
  if (saved.state === 'missing' || !baseDomain) return failed('The settings for names in DNS were just removed');
  if (saved.state === 'unreadable') {
    return failed('The keys of Porkbun cannot be opened. Enter them again in Settings > Integrations');
  }
  const target = findMachine(database, machineId);
  if (!target?.name) return failed(noNameProblem);
  const { wanted, untouchedTypes } = findWantedRecords(database, target, target.name, baseDomain);
  if (wanted.length === 0 && untouchedTypes.length === 0 && !hasRecords(database, target)) {
    return skipped(`${describeMissingAddress(database, target)}, so it creates no names`);
  }
  return { status: 'ready', address, keys: saved.keys, baseDomain };
}

function describeMissingAddress(database: Reader, { id }: Machine): string {
  const other = database
    .select({ id: machineAddress.id })
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, id), eq(machineAddress.status, 'active')))
    .get();
  return `Fleet knows no public address of this machine${other ? ', only private ones' : ''}`;
}

interface NamesPlan extends CurrentRecords, RecordPlan {}

/**
 * What happens to the names of a machine, from what is at the provider now. Changes nothing. The preview and the job
 * both come from here.
 */
function planNames(
  database: Reader,
  target: Machine & { name: string },
  { baseDomain, present }: { baseDomain: string; present: PresentDnsRecord[] },
): NamesPlan {
  const domainId = findDomain(database, baseDomain)?.id;
  const saved = domainId === undefined ? [] : listManaged(database, target, domainId);
  const unfinished =
    domainId === undefined
      ? []
      : listUnfinishedChanges(database, domainId).filter(({ record }) => isNameOf(target, record));
  const current = findCurrentRecords(saved, unfinished, present);
  const names = findWantedRecords(database, target, target.name, baseDomain);
  return { ...current, ...planRecords({ domain: baseDomain, managed: current.managed, present, ...names }) };
}

/** What the next call of `publishMachineNames` will do. With a new identifier, what it will do after that was saved. */
export async function previewMachineNames(
  database: Reader,
  settings: PorkbunSettings,
  { machineId, newIdentifier }: { machineId: string; newIdentifier: string | null },
  limitMilliseconds = previewLimitMilliseconds,
): Promise<NamesPreview> {
  const access = prepareNames(database, settings, machineId);
  if (access.status === 'skipped') return { state: 'none', reason: access.note };
  if (access.status === 'failed') return { state: 'refused', problem: access.problem };
  if (newIdentifier !== null && !keepsNames(database, settings, machineId)) {
    return { state: 'none', reason: 'Fleet has made no names in DNS for this machine, so nothing changes there' };
  }
  const { address, keys, baseDomain } = access;
  const signal = AbortSignal.timeout(limitMilliseconds);
  let present: PresentDnsRecord[];
  try {
    present = await connectToPorkbun({ address, keys, signal }).list(baseDomain);
  } catch (error) {
    if (signal.aborted) return { state: 'unknown', problem: 'Porkbun does not answer' };
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('The names in DNS could not be previewed', error);
    return { state: error.isTemporary ? 'unknown' : 'refused', problem: error.message };
  }
  const target = findMachine(database, machineId);
  if (!target?.name) return { state: 'refused', problem: noNameProblem };
  const wantedMachine = { ...target, name: target.name, identifier: newIdentifier ?? target.identifier };
  const { records, lost } = planNames(database, wantedMachine, { baseDomain, present });
  const notes = lost.map((record) => describeLoss(baseDomain, record));
  if (newIdentifier !== null && !records.some(({ name }) => name === newIdentifier)) {
    notes.push(`${newIdentifier} gets no name in DNS, because the public address was not found on the machine lately`);
  }
  return {
    state: 'planned',
    records: records.map((record) => ({
      outcome: record.outcome,
      type: record.type,
      name: wholeName(baseDomain, record),
      present: record.present,
      wanted: record.wanted,
      explanation: record.explanation,
    })),
    notes,
  };
}

const describeLoss = (baseDomain: string, record: ManagedRecord) =>
  `${describeRecord(baseDomain, record)} was deleted outside Fleet`;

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
  const access = prepareNames(database, settings, machineId);
  if (access.status !== 'ready') return access;
  const { address, keys, baseDomain } = access;
  const lines: string[] = [];
  try {
    const provider = connectToPorkbun({ address, keys, signal });
    const present = await provider.list(baseDomain);
    const { id: domainId, nameserversOk } = findOrAddBaseDomain(database, baseDomain, provider.key);
    const zone: Zone = {
      database,
      provider,
      domainId,
      domainName: baseDomain,
      actor,
      say: (line) => lines.push(line),
    };
    if (!nameserversOk) await checkBeforeFirstChange(zone);
    // Read only now, because the owner can change the machine while Porkbun is asked. Nothing waits from here to the first
    // change, so that `keepsNames` always sees that there are names.
    const target = findMachine(database, machineId);
    if (!target?.name) return failed(noNameProblem);
    const namedMachine = { ...target, name: target.name };
    const { managed, records, alreadyRight } = database.transaction(
      (transaction) => {
        const plan = planNames(transaction, namedMachine, { baseDomain, present });
        saveCurrentRecords(transaction, zone, plan, { machineId, present });
        return plan;
      },
      { behavior: 'immediate' },
    );

    const conflicts = records.filter(({ outcome }) => outcome === 'conflict');
    lines.push(...records.flatMap(({ outcome, message }) => (message && outcome !== 'conflict' ? [message] : [])));
    if (conflicts.length > 0) return failed(conflicts.map(({ message }) => message).join('. '), lines);
    for (const { record, after } of alreadyRight) {
      noteOutsideChange(zone, record, after);
    }
    const groupId = managed.find((record) => record.groupId)?.groupId ?? randomUUID();
    const why = { reason: `Names of ${target.name}`, saveId: randomUUID() };
    for (const { change } of records) {
      if (change) await makeChange(zone, completeChange(change, { machineId, groupId }), why);
    }
    return { status: 'succeeded', lines: [...new Set(lines)] };
  } catch (error) {
    if (error instanceof RecordsChanged) return failed(error.message, lines);
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('Names in DNS could not be updated', error);
    return failed(error.message, lines);
  }
}

const findMachine = (database: Reader, machineId: string): Machine | undefined =>
  database.select().from(machine).where(eq(machine.id, machineId)).get();

const findDomain = (database: Reader, name: string) =>
  database.select().from(domain).where(eq(domain.name, name)).get();

/** Adds what Fleet keeps with the names of a machine. */
function completeChange(
  change: RecordChange,
  { machineId, groupId }: { machineId: string; groupId: string },
): ZoneChange {
  if (change.action === 'delete') return change;
  if (change.action === 'edit') return { ...change, after: { ...savedRecordOf(change.record), ...change.after } };
  const link = {
    ...noLink,
    machineId,
    addressMode: 'primary' as const,
    groupId: change.after.type === 'CNAME' ? null : groupId,
    reach: 'internet' as const,
    purpose: machineNamePurpose,
  };
  return { action: 'create', after: { ...change.after, ttl: recordTtlSeconds, prio: null, link } };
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

const isNameOf = (target: Machine, { machineId, owner, purpose }: ManagedRecord) =>
  machineId === target.id && owner === 'fleet' && purpose === machineNamePurpose;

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
export const findOrAddBaseDomain = (database: Database, name: string, provider: string) =>
  database.transaction(
    (transaction) => {
      const known = findDomain(transaction, name);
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
function saveCurrentRecords(
  transaction: Transaction,
  zone: Zone,
  { managed, settled, lost }: CurrentRecords,
  { machineId, present }: { machineId: string; present: PresentDnsRecord[] },
) {
  const { domainId, say, domainName } = zone;
  const now = new Date();
  settleChanges(transaction, zone, settled);
  for (const record of managed) {
    // The TTL is the owner's to change at the provider. It is not a reason to stop.
    const ttl = present.find(({ externalId }) => externalId === record.externalId)?.ttl ?? record.ttl;
    transaction.update(dnsRecord).set({ ttl, lastSyncedAt: now }).where(eq(dnsRecord.id, record.id)).run();
  }
  for (const record of lost) {
    transaction.delete(dnsRecord).where(eq(dnsRecord.id, record.id)).run();
    const message = describeLoss(domainName, record);
    recordForMachines(transaction, [machineId], message, zone.provider.key);
    say(message);
  }
  transaction.update(domain).set({ lastSyncedAt: now }).where(eq(domain.id, domainId)).run();
}

/** Follows a change that somebody else made. It is in the history like one of Fleet's own. */
function noteOutsideChange(zone: Zone, record: ManagedRecord, values: DnsRecordValues) {
  const { database, domainName, provider, say } = zone;
  const message = `${describeRecord(domainName, values)} was already changed to ${values.content} outside Fleet`;
  const after = { ...savedRecordOf(record), ...values };
  database.transaction((transaction) => {
    noteChange(transaction, { record, after, actor: provider.key, reason: changedOutside, saveId: randomUUID() });
    transaction
      .update(dnsRecord)
      .set({ ...columnsOf(after), outside: null })
      .where(eq(dnsRecord.id, record.id))
      .run();
    recordForMachines(transaction, [record.machineId], message, provider.key);
  });
  say(message);
}
