import { inArray } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsRecord } from '../database/schema';
import { isAddressType, type ManagedRecord } from './planRecords';
import type { SavedRecord } from './savedRecord';

interface Change {
  recordId: string;
  before: SavedRecord | null;
  after: SavedRecord | null;
}

/**
 * The A and AAAA records that are in one entry with a record of these changes, and are not in the changes themselves. A record
 * that changes its name leaves one entry and joins another, so both names count.
 */
export function listSiblings(database: Reader, changes: readonly Change[]): ManagedRecord[] {
  const records = changes.flatMap(({ before, after }) => [before ?? [], after ?? []].flat());
  const groupIds = records.flatMap(({ link }) => link?.groupId ?? []);
  const ownIds = changes.map(({ recordId }) => recordId);
  return database
    .select()
    .from(dnsRecord)
    .where(inArray(dnsRecord.groupId, groupIds))
    .orderBy(dnsRecord.type)
    .all()
    .filter(
      (row) =>
        isAddressType(row.type) &&
        !ownIds.includes(row.id) &&
        // Somebody who renames a record at the provider takes it out of the entry.
        records.some(({ name, link }) => name === row.name && link?.groupId === row.groupId),
    );
}

export const listSiblingsOf = (
  database: Reader,
  changes: readonly { recordId: string; saved: SavedRecord | null; after: SavedRecord | null }[],
) =>
  listSiblings(
    database,
    changes.map(({ recordId, saved, after }) => ({ recordId, before: saved, after })),
  );
