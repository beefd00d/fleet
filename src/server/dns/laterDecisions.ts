import { and, desc, eq, gt, ne, or, sql } from 'drizzle-orm';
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

const isAboutAddress = ({ saved, after }: PlannedChange) =>
  [saved, after].some((record) => record !== null && isAddressType(record.type));

const namesOf = ({ domainId, saved, after }: PlannedChange) =>
  [saved, after].flatMap((record) => (record ? `${domainId} ${record.name}` : []));

/** Whether a save says what becomes of the record of this change. An address goes with all others of its name. */
const decidesAbout = ({ changes, coversNames = false }: Decision, change: PlannedChange) =>
  isAboutAddress(change)
    ? coversNames &&
      changes.some((other) => isAboutAddress(other) && namesOf(other).some((name) => namesOf(change).includes(name)))
    : changes.some(({ recordId }) => recordId === change.recordId);

/** The changes that no later save decides about again, whether its job has made that already or still has to. */
export function listChangesThatCount(database: Reader, { saveId, changes }: RecordsSave): PlannedChange[] {
  const place = readPlace(database, saveId);
  if (place === null) return changes;
  const later = database
    .select({ parameters: job.parameters })
    .from(job)
    .innerJoin(jobStep, and(eq(jobStep.jobId, job.id), eq(jobStep.key, 'change_records')))
    .where(and(gt(jobPlace, place), ne(saveIdOf, saveId), or(hasChangeAhead, eq(jobStep.status, 'succeeded'))))
    .all()
    .flatMap(({ parameters }) => recordsSaveSchema.safeParse(parameters.save).data ?? []);
  return changes.filter((change) => !later.some((save) => decidesAbout(save, change)));
}

/** Whether a job still has to change something that this save decides about. */
export const isDecisionWaiting = (database: Reader, save: Decision) =>
  database
    .select({ parameters: job.parameters })
    .from(job)
    .innerJoin(jobStep, and(eq(jobStep.jobId, job.id), eq(jobStep.key, 'change_records')))
    .where(hasChangeAhead)
    .all()
    .flatMap(({ parameters }) => recordsSaveSchema.safeParse(parameters.save).data ?? [])
    .some((waiting) => waiting.changes.some((change) => decidesAbout(save, change)));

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
  if (saved === null || isForeign || !decidesAbout(save, change)) return change;
  if (isAt(row, saved) || isAt(row, after)) return change;
  const last = database
    .select()
    .from(dnsChange)
    .where(and(eq(dnsChange.domainId, change.domainId), eq(dnsChange.result, 'succeeded')))
    .orderBy(desc(dnsChange.changedAt), desc(sql`${dnsChange}.rowid`))
    .all()
    .find(({ dnsRecordId, before }) =>
      // A record that was deleted has no row that the history could point at.
      dnsRecordId === null
        ? row === undefined && before !== null && isSameName(savedRecordSchema.parse(before), saved)
        : dnsRecordId === change.recordId,
    );
  if (!last?.saveId) return change;
  const place = readPlace(database, save.saveId);
  const lastPlace = readPlace(database, last.saveId);
  const isEarlier = place !== null && lastPlace !== null && lastPlace < place;
  if (!isEarlier || !isAt(row, last.after === null ? null : savedRecordSchema.parse(last.after))) return change;
  const present = row ? savedRecordOf(row) : null;
  // A TTL that this save does not change stays.
  const isTtlKept = after !== null && after.ttl === saved.ttl;
  return {
    ...change,
    seen: present,
    saved: present,
    after: present && isTtlKept ? { ...after, ttl: present.ttl } : after,
  };
}

const isAt = (row: ManagedRecord | undefined, record: SavedRecord | null) =>
  record === null ? row === undefined : row !== undefined && isUnchanged(row, record);
