import { and, eq, notExists, notInArray } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { OutsideRecord } from '../../shared';
import type { Database, Transaction } from '../database/connection';
import { dnsChange, dnsRecord, domain } from '../database/schema';
import {
  DnsProviderError,
  logProviderFailure,
  type DnsProvider,
  type PresentDnsRecord,
  type ProviderDomain,
} from '../integrations/dnsProvider';
import { connectToPorkbun } from '../integrations/porkbun';
import { readPorkbunKeys, type PorkbunSettings } from '../integrations/porkbunAccess';
import { writeSavedSetting } from '../savedSettings';
import { listUnfinishedChanges, recordForMachines, settleChanges, type Zone } from './changeRecords';
import { findOrAddBaseDomain } from './machineNames';
import {
  describeBeside,
  describeRecord,
  describeValue,
  findCurrentRecords,
  isUnchanged,
  type ManagedRecord,
} from './planRecords';

export const readingKey = 'dns_reading';
/** What the last reading found out about the domains themselves. Their records are in `dns_record`. */
export const readingSchema = z.object({
  askedAt: z.iso.datetime(),
  /** Why there is no list of domains, or null. */
  problem: z.string().nullable(),
  /** By domain: why its records could not be read, or could not be changed. */
  problems: z.record(z.string(), z.string()),
});

export type ReadingResult =
  | { status: 'skipped'; note: string }
  | { status: 'succeeded'; lines: string[] }
  | { status: 'failed'; problem: string };

/**
 * Asks the provider for its domains, and reads the records of those that are managed. Changes nothing at the provider.
 * Never run it beside another call that reads or changes DNS: see `oneAtATime`.
 */
export async function readDomains(
  database: Database,
  settings: PorkbunSettings,
  signal: AbortSignal,
): Promise<ReadingResult> {
  const saved = readPorkbunKeys(settings);
  if (saved.state === 'missing') {
    return { status: 'skipped', note: 'Porkbun is not set up. Enter its keys in Settings > Integrations' };
  }
  if (saved.state === 'unreadable') {
    return save(database, 'The Porkbun API keys cannot be decrypted. Enter them again in Settings > Integrations');
  }
  const provider = connectToPorkbun({ address: settings.FLEET_PORKBUN_ADDRESS, keys: saved.keys, signal });
  let listed: ProviderDomain[];
  try {
    listed = await provider.listDomains();
  } catch (error) {
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('The domains could not be read', error);
    return save(database, error.message);
  }
  saveDomains(database, listed, { provider: provider.key, baseDomain: settings.FLEET_BASE_DOMAIN });

  const lines: string[] = [];
  const problems: Record<string, string> = {};
  for (const { name, isApiAccessOn } of listed) {
    if (!isApiAccessOn) problems[name] = 'API access is off for this domain. Turn it on in its settings at Porkbun';
  }
  for (const { id, name } of database.select().from(domain).where(eq(domain.managed, true)).all()) {
    if (!listed.some((candidate) => candidate.name === name)) {
      problems[name] = 'The Porkbun API key can no longer see this domain. Add the domain to the key at Porkbun';
      continue;
    }
    try {
      const count = await readRecords({ database, provider, domainId: id, domainName: name, signal });
      if (count !== null) lines.push(`${name}: ${count} ${count === 1 ? 'record' : 'records'}`);
      delete problems[name];
    } catch (error) {
      if (!(error instanceof DnsProviderError)) throw error;
      logProviderFailure('The records of a domain could not be read', error);
      problems[name] = error.message;
      lines.push(`${name}: ${error.message}`);
    }
  }
  save(database, null, problems);
  return { status: 'succeeded', lines };
}

function save(database: Database, problem: string | null, problems: Record<string, string> = {}): ReadingResult {
  const reading: z.infer<typeof readingSchema> = { askedAt: new Date().toISOString(), problem, problems };
  writeSavedSetting(database, readingKey, reading);
  return problem === null ? { status: 'succeeded', lines: [] } : { status: 'failed', problem };
}

/** A domain that the key cannot see any more goes, unless Fleet has ever had something to do with it. */
function saveDomains(
  database: Database,
  listed: readonly ProviderDomain[],
  { provider, baseDomain }: { provider: string; baseDomain: string | undefined },
) {
  const names = listed.map(({ name }) => name);
  if (baseDomain && names.includes(baseDomain)) findOrAddBaseDomain(database, baseDomain, provider);
  database.transaction(
    (transaction) => {
      for (const name of names) {
        transaction.insert(domain).values({ name, provider }).onConflictDoNothing({ target: domain.name }).run();
      }
      const records = transaction.select({ id: dnsRecord.id }).from(dnsRecord).where(eq(dnsRecord.domainId, domain.id));
      const changes = transaction.select({ id: dnsChange.id }).from(dnsChange).where(eq(dnsChange.domainId, domain.id));
      transaction
        .delete(domain)
        .where(
          and(
            eq(domain.managed, false),
            eq(domain.isBase, false),
            notInArray(domain.name, names),
            notExists(records),
            notExists(changes),
          ),
        )
        .run();
    },
    { behavior: 'immediate' },
  );
}

interface DomainReading {
  database: Database;
  provider: DnsProvider;
  domainId: string;
  domainName: string;
  signal: AbortSignal;
}

/** Gives the number of records, or null when the domain was taken off the list of managed ones in the meantime. */
async function readRecords({ database, provider, domainId, domainName, signal }: DomainReading) {
  const present = await provider.list(domainName);
  const { areNameserversOk } = await provider.checkDomain(domainName).catch((error: unknown) => {
    if (!(error instanceof DnsProviderError)) throw error;
    logProviderFailure('The domain could not be checked', error);
    return { areNameserversOk: null };
  });
  signal.throwIfAborted();
  const zone: Zone = {
    database,
    provider,
    domainId,
    domainName,
    actor: provider.key,
    saveId: null,
    say: () => undefined,
  };
  return database.transaction(
    (transaction) => {
      const row = transaction.select().from(domain).where(eq(domain.id, domainId)).get();
      if (!row?.managed) return null;
      settleChanges(
        transaction,
        zone,
        findCurrentRecords([], listUnfinishedChanges(transaction, domainId), present).settled,
      );
      compareWithSaved(transaction, zone, present);
      transaction
        .update(domain)
        .set({ nameserversOk: areNameserversOk, lastSyncedAt: new Date() })
        .where(eq(domain.id, domainId))
        .run();
      return present.length;
    },
    { behavior: 'immediate' },
  );
}

/** Follows what others made, and only notes what they did to the records of Fleet. */
function compareWithSaved(transaction: Transaction, zone: Zone, present: readonly PresentDnsRecord[]) {
  const { domainId } = zone;
  const now = new Date();
  const saved = transaction.select().from(dnsRecord).where(eq(dnsRecord.domainId, domainId)).all();
  const byExternalId = new Map(saved.map((row) => [row.externalId, row]));
  for (const { externalId, note: _, ...values } of present) {
    const row = byExternalId.get(externalId);
    if (!row) {
      transaction
        .insert(dnsRecord)
        .values({ ...values, domainId, externalId, owner: 'external', lastSyncedAt: now })
        .run();
    } else if (row.owner === 'external') {
      transaction
        .update(dnsRecord)
        .set({ ...values, lastSyncedAt: now })
        .where(eq(dnsRecord.id, row.id))
        .run();
    } else {
      const { ttl, ...rest } = values;
      noteOutside(transaction, zone, row, isUnchanged(values, row) ? null : { state: 'changed', ...rest, ttl });
      transaction.update(dnsRecord).set({ ttl, lastSyncedAt: now }).where(eq(dnsRecord.id, row.id)).run();
    }
  }
  const found = new Set(present.map(({ externalId }) => externalId));
  for (const row of saved.filter(({ externalId }) => externalId === null || !found.has(externalId))) {
    if (row.owner === 'fleet') noteOutside(transaction, zone, row, { state: 'deleted' });
    else transaction.delete(dnsRecord).where(eq(dnsRecord.id, row.id)).run();
  }
}

/** Fleet's own values stay beside those of the provider until the owner has chosen. */
function noteOutside(transaction: Transaction, zone: Zone, row: ManagedRecord, outside: OutsideRecord | null) {
  if (isDeepStrictEqual(row.outside, outside)) return;
  transaction.update(dnsRecord).set({ outside }).where(eq(dnsRecord.id, row.id)).run();
  const name = describeRecord(zone.domainName, row);
  const messages = {
    changed: () =>
      `${name} was changed outside Fleet: ${describeValue(row)} → ${outside?.state === 'changed' ? describeBeside(zone.domainName, outside, row) : ''}`,
    deleted: () => `${name} was deleted outside Fleet`,
    same: () => `${name} matches the value saved in Fleet again`,
  };
  recordForMachines(transaction, [row.machineId], messages[outside?.state ?? 'same'](), zone.provider.key);
}

/**
 * After the owner turned **Managed** off, Fleet keeps only its own records, which stay at the provider. One whose deletion
 * has no answer yet stays too, because the next reading finds out by it whether it was made.
 */
export const forgetForeignRecords = (transaction: Transaction, domainId: string) =>
  transaction
    .delete(dnsRecord)
    .where(
      and(
        eq(dnsRecord.domainId, domainId),
        eq(dnsRecord.owner, 'external'),
        notExists(
          transaction
            .select({ id: dnsChange.id })
            .from(dnsChange)
            .where(and(eq(dnsChange.dnsRecordId, dnsRecord.id), eq(dnsChange.result, 'pending'))),
        ),
      ),
    )
    .run();
