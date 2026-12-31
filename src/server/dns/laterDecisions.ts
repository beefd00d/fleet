import { and, desc, eq, exists, gt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsChange, job, jobStep } from '../database/schema';
import { hasChangeAhead } from '../jobs/runningJobs';
import { isAddressType, isSameName, isUnchanged, type ManagedRecord } from './planRecords';
import { recordsSaveSchema, type PlannedChange, type RecordsSave } from './recordsSave';
import { savedRecordOf, savedRecordSchema, type SavedRecord } from './savedRecord';

// Two saves of the owner can be about the same name, such as a move that was cut off and one back. The last one counts.

const saveIdOf = sql`json_extract(${job.parameters}, '$.save.saveId')`;

type Decision = Pick<RecordsSave, 'changes' | 'coversNames'>;

/**
 * The place of a save among all jobs, in the order in which they were added. That is finer than a time. A job that is run
 * again after it had succeeded is a new row for the same decision.
 */
const jobPlace = sql<number>`${job}.rowid`;
const readPlace = (database: Reader, saveId: string): number | null =>
  database
    .select({ place: sql<number | null>`min(${jobPlace})` })
    .from(job)
    .where(eq(saveIdOf, saveId))
    .get()?.place ?? null;

/** Deleting an extra address of others is about that record only, although its save has all that it changes of the name. */
const isAboutName = ({ saved, after, isForeign = false }: PlannedChange) =>
  !isForeign && [saved, after].some((record) => record !== null && isAddressType(record.type));

const namesOf = ({ domainId, saved, after }: PlannedChange) =>
  [saved, after].flatMap((record) => (record ? `${domainId} ${record.name}` : []));

/**
 * Whether a save says what becomes of the record of this change. An address goes with all others of its name, so a save of
 * single records decides nothing about one that is part of a save of whole names.
 */
function decidesAbout(
  { changes, coversNames = false }: Decision,
  change: PlannedChange,
  { isOfWholeName = true }: { isOfWholeName?: boolean } = {},
) {
  if (!isAboutName(change)) return changes.some(({ recordId }) => recordId === change.recordId);
  if (coversNames) {
    return changes.some((other) => isAboutName(other) && namesOf(other).some((name) => namesOf(change).includes(name)));
  }
  return !isOfWholeName && changes.some(({ recordId }) => recordId === change.recordId);
}

/** The saves whose job fits, once for each job. */
const listSaves = (database: Reader, condition: SQL | undefined): RecordsSave[] =>
  database
    .select({ parameters: job.parameters })
    .from(job)
    .innerJoin(jobStep, and(eq(jobStep.jobId, job.id), eq(jobStep.key, 'change_records')))
    .where(condition)
    .all()
    .flatMap(({ parameters }) => recordsSaveSchema.safeParse(parameters.save).data ?? []);

/** The changes that no later save decides about again, whether its job has made that already or still has to. */
export function listChangesThatCount(
  database: Reader,
  { saveId, changes, coversNames = false }: RecordsSave,
): PlannedChange[] {
  const place = readPlace(database, saveId);
  if (place === null) return changes;
  // A save that failed or was left out in part counts too when it has made something.
  const hasMadeSomething = exists(
    database
      .select({ id: dnsChange.id })
      .from(dnsChange)
      .where(and(eq(dnsChange.saveId, saveIdOf), eq(dnsChange.result, 'succeeded'))),
  );
  const later = listSaves(
    database,
    and(gt(jobPlace, place), or(hasChangeAhead, eq(jobStep.status, 'succeeded'), hasMadeSomething)),
  );
  // One that is only run again now is no later decision.
  const isLater = (save: RecordsSave) => (readPlace(database, save.saveId) ?? 0) > place;
  return changes.filter(
    (change) => !later.some((save) => decidesAbout(save, change, { isOfWholeName: coversNames }) && isLater(save)),
  );
}

/** Whether a job still has to change something that this save decides about. */
export const isDecisionWaiting = (database: Reader, save: Decision) =>
  listSaves(database, hasChangeAhead).some(({ changes }) => changes.some((change) => decidesAbout(save, change)));

/**
 * What an earlier save of the owner made of a record after this one was queued is no reason to stop: this one is the later
 * decision. It then begins with what is there now. A change by anybody else stays a reason.
 */
export function beginAfterEarlier(
  database: Reader,
  save: RecordsSave,
  { change, row }: { change: PlannedChange; row: ManagedRecord | undefined },
): PlannedChange {
  const { saved, after, isForeign } = change;
  if (saved === null || isForeign) return change;
  const isAboutTtl = after !== null && after.ttl !== saved.ttl;
  const isAt = (record: SavedRecord | null) =>
    record === null
      ? row === undefined
      : row !== undefined && isUnchanged(row, record) && (!isAboutTtl || row.ttl === record.ttl);
  if (isAt(saved) || isAt(after)) return change;
  const last = readLastState(database, change, { saved, row });
  if (!last || !isAt(last.record)) return change;
  const [lastSave] = listSaves(database, eq(saveIdOf, last.saveId));
  if (!lastSave || !decidesAbout(save, change, { isOfWholeName: lastSave.coversNames ?? false })) return change;
  const place = readPlace(database, save.saveId);
  const lastPlace = readPlace(database, last.saveId);
  // The same one when it runs again.
  if (place === null || lastPlace === null || lastPlace > place) return change;
  const present = row ? savedRecordOf(row) : null;
  return {
    ...change,
    seen: present,
    saved: present,
    // A TTL that this save does not change stays.
    after: present && after && !isAboutTtl ? { ...after, ttl: present.ttl } : after,
  };
}

/** What the last change in the history left of a record, and the save that it belongs to. */
function readLastState(
  database: Reader,
  { domainId, recordId }: PlannedChange,
  { saved, row }: { saved: SavedRecord; row: ManagedRecord | undefined },
): { saveId: string; record: SavedRecord | null } | undefined {
  const isOfRecord = (record: SavedRecord | null) => record !== null && isSameName(record, saved);
  const last = database
    .select()
    .from(dnsChange)
    .where(and(eq(dnsChange.domainId, domainId), ne(dnsChange.result, 'pending')))
    .orderBy(desc(dnsChange.changedAt), desc(sql`${dnsChange}.rowid`))
    .all()
    .map(({ before, after, ...values }) => ({
      ...values,
      before: before === null ? null : savedRecordSchema.parse(before),
      after: after === null ? null : savedRecordSchema.parse(after),
    }))
    .find(({ dnsRecordId, before, after, result }) => {
      if (dnsRecordId !== null) return dnsRecordId === recordId && result === 'succeeded';
      // Without its row the history points at nothing. It was deleted, or never created.
      return row === undefined && (result === 'succeeded' ? isOfRecord(before) : before === null && isOfRecord(after));
    });
  if (!last?.saveId) return undefined;
  return { saveId: last.saveId, record: last.result === 'succeeded' ? last.after : null };
}
