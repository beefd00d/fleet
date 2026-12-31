import { and, eq, inArray } from 'drizzle-orm';
import type { AddressFamily } from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain } from '../database/schema';
import type { RecordsSave } from './recordsSave';
import { isAddressType, isUnchanged, wholeName } from './planRecords';
import { familyOfType } from './recordAddresses';
import { listSiblingsOf } from './siblings';

/** What a save makes of one name, for looking at it from outside afterwards. */
export interface PointedSave {
  name: string;
  /** Whether visitors can get there at all: the nameservers of the domain are those of the provider. Null when unknown. */
  areNameserversOk: boolean | null;
  /** The names of those that the domain has at the provider. */
  nameservers: string[];
  /** False from turning **Managed** on until the first reading after that, which finds the nameservers. */
  isRead: boolean;
  /** `address` is null for a family that has no record any more, and `before` for one that had none. */
  records: { type: 'A' | 'AAAA'; family: AddressFamily; address: string | null; before: string | null }[];
  /** Something else is saved for the name by now, so what is in public DNS says nothing about it. */
  isOutdated: boolean;
}

/** Whether a save points exactly one name at an address. */
export function pointsOneName({ changes, coversNames }: RecordsSave): boolean {
  const records = changes.flatMap(({ domainId, saved, after }) =>
    [saved, after].flatMap((record) => (record ? { domainId, type: record.type, name: record.name } : [])),
  );
  const [first] = records;
  return (
    Boolean(coversNames) &&
    changes.some(({ after }) => after !== null) &&
    records.every(
      ({ domainId, type, name }) => isAddressType(type) && domainId === first?.domainId && name === first.name,
    )
  );
}

export function readPointedSave(database: Reader, { changes }: RecordsSave): PointedSave | null {
  const [first] = changes;
  const record = first?.after ?? first?.saved;
  if (!first || !record) return null;
  const target = database.select().from(domain).where(eq(domain.id, first.domainId)).get();
  if (!target) return null;
  const rows = database
    .select()
    .from(dnsRecord)
    .where(
      inArray(
        dnsRecord.id,
        changes.map(({ recordId }) => recordId),
      ),
    )
    .all();
  const isAsSaved = changes.every(({ recordId, after }) => {
    const row = rows.find(({ id }) => id === recordId);
    return after === null ? !row : row !== undefined && !row.outside && isUnchanged(row, after);
  });
  return {
    name: wholeName(target.name, record),
    areNameserversOk: target.nameserversOk,
    nameservers: listNameservers(database, target.id),
    isRead: target.lastSyncedAt !== null,
    records: changes.map(({ saved, after }) => {
      const type = (after ?? saved)?.type === 'AAAA' ? ('AAAA' as const) : ('A' as const);
      return { type, family: familyOfType(type), address: after?.content ?? null, before: saved?.content ?? null };
    }),
    isOutdated: !isAsSaved || !target.managed || listSiblingsOf(database, changes).length > 0,
  };
}

const listNameservers = (database: Reader, domainId: string) =>
  database
    .select({ content: dnsRecord.content })
    .from(dnsRecord)
    .where(and(eq(dnsRecord.domainId, domainId), eq(dnsRecord.type, 'NS'), eq(dnsRecord.name, '')))
    .orderBy(dnsRecord.content)
    .all()
    .map(({ content }) => content.toLowerCase().replace(/\.$/, ''));
