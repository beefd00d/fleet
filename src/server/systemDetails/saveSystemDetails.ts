import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { systemSections, type JsonValue, type SystemSection } from '../../shared';
import type { Transaction } from '../database/connection';
import { systemDetails } from '../database/schema';
import { describeError, writeLog } from '../log';
import type { PartAnswer, SectionAnswers } from './describeSections';
import { itemId } from './itemId';
import { sectionParts, type ListPart } from './parts';
import {
  hashSection,
  restoreVersion,
  shortenVersion,
  stripChanging,
  type ReadingNotes,
  type SectionData,
} from './versions';

type StoredVersion = Pick<typeof systemDetails.$inferSelect, 'id' | 'data' | 'hash' | 'firstSeenAt' | 'lastSeenAt'>;

const keptMilliseconds = 365 * 86_400_000;
// The machine decides what it answers. These keep one that lies from filling the database.
const longestText = 1100;
const mostItems = 10_000;
const mostHistoryBytes = 5 * 1024 ** 2;
const cutListProblem = `Only the first ${mostItems} are kept`;
/** Control characters, those that cannot be seen or that turn the text after them around, and halves of a character that was cut. */
const misleadingCharacters = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const replacementCharacter = '\uFFFD';

function cleanTexts(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.length > longestText ? `${value.slice(0, longestText)}…` : value;
    return text.replace(misleadingCharacters, replacementCharacter);
  }
  if (Array.isArray(value)) return value.map(cleanTexts);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, cleanTexts(inner)]));
}

/** In an order that does not depend on the machine, unless it means something. Two items with the same ID get numbers. */
function arrangeItems(part: ListPart, items: unknown[]): object[] {
  const seen = new Map<string, number>();
  const texts = new Set<string>();
  const arranged = (items as object[]).filter((item) => {
    const text = JSON.stringify(item);
    if (texts.has(text)) return false;
    texts.add(text);
    return true;
  });
  const numbered = arranged.map((item) => {
    const id = part.id(item);
    const copy = (seen.get(id) ?? 0) + 1;
    seen.set(id, copy);
    return copy === 1 ? item : { ...item, copy };
  });
  if (part.isOrdered) return numbered;
  const ids = new Map(numbered.map((item) => [item, itemId(part, item)]));
  return numbered.toSorted((first, second) => ((ids.get(first) ?? '') < (ids.get(second) ?? '') ? -1 : 1));
}

interface MergedList {
  items: object[];
  kept: string[];
}

/**
 * The list of an answer, with the items of before that an incomplete answer cannot rule out. One that was there under the same problems
 * and is gone now, is gone.
 */
function mergeList(
  part: ListPart,
  found: unknown[],
  before: object[] | undefined,
  {
    isBlind,
    keptBefore,
    canMiss = () => true,
  }: {
    isBlind: 'no' | 'as before' | 'in another way';
    keptBefore: string[];
    canMiss?: ((item: object) => boolean) | undefined;
  },
): MergedList {
  const known = new Map((before ?? []).map((item) => [itemId(part, item), item]));
  const items = arrangeItems(part, found).map((item) => {
    const previous = part.settle && known.get(itemId(part, item));
    return previous && part.settle ? (part.settle(item, previous) as object) : item;
  });
  if (isBlind === 'no') return { items, kept: [] };
  // A field that such an answer leaves empty is not known, and not gone.
  const filled = items.map((item) => fillEmpty(item, known.get(itemId(part, item))));
  const present = new Set(items.map((item) => itemId(part, item)));
  const kept = [...known].filter(
    ([id, item]) => !present.has(id) && canMiss(item) && (isBlind === 'in another way' || keptBefore.includes(id)),
  );
  const together = part.isOrdered
    ? putBack(part, filled, before ?? [], new Set(kept.map(([id]) => id)))
    : [...filled, ...kept.map(([, item]) => item)];
  return { items: arrangeItems(part, together), kept: kept.map(([id]) => id) };
}

const fillEmpty = (item: object, before: object | undefined): object =>
  before
    ? Object.fromEntries(
        Object.entries(item).map(([key, value]) => [key, value ?? (before as Record<string, unknown>)[key] ?? null]),
      )
    : item;

/** Each kept item behind the one that it was behind before, so that the order does not seem to change. */
function putBack(part: ListPart, items: object[], before: object[], kept: Set<string>): object[] {
  const followers = new Map<string | null, object[]>();
  let last: string | null = null;
  const present = new Set(items.map((item) => itemId(part, item)));
  for (const item of before) {
    const id = itemId(part, item);
    if (present.has(id)) last = id;
    else if (kept.has(id)) followers.set(last, [...(followers.get(last) ?? []), item]);
  }
  return [
    ...(followers.get(null) ?? []),
    ...items.flatMap((item) => [item, ...(followers.get(itemId(part, item)) ?? [])]),
  ];
}

/** What Fleet knows about a section after an answer. `isRead` is false when the answer has none of its values. */
function mergeSection(
  section: SystemSection,
  answers: Record<string, PartAnswer | undefined>,
  before: SectionData | undefined,
  seenAt: Date,
): { data: SectionData; isRead: boolean } {
  const merged: SectionData = {};
  const notes = { unread: {}, partial: {}, kept: {} } satisfies Required<ReadingNotes> as Required<ReadingNotes>;
  let isRead = false;
  for (const [key, part] of Object.entries(sectionParts[section])) {
    const answer = answers[key];
    const old = before?.[key];
    if (!answer || 'reason' in answer) {
      if (old !== undefined) merged[key] = old;
      const wasPartial = before?.now?.partial?.[key];
      if (wasPartial) notes.partial[key] = wasPartial;
      const wasKept = before?.now?.kept?.[key];
      if (wasKept) notes.kept[key] = wasKept;
      const wasUnread = before?.now?.unread?.[key];
      if (answer) {
        const reason = cleanTexts(answer.reason) as string;
        notes.unread[key] = { reason, since: wasUnread?.since ?? seenAt.toISOString() };
      } else if (wasUnread) notes.unread[key] = wasUnread;
      continue;
    }
    if ('isAbsent' in answer) {
      isRead = true;
      continue;
    }
    const value = cleanTexts(answer.value);
    if (part.kind === 'value') {
      // Null in an incomplete answer means that nobody could tell.
      if (value === null && answer.problems) {
        if (old !== undefined) merged[key] = old;
        const reason = cleanTexts(answer.problems.join('. ')) as string;
        notes.unread[key] = { reason, since: before?.now?.unread?.[key]?.since ?? seenAt.toISOString() };
        continue;
      }
      isRead = true;
      const isSettled = part.settle && old !== undefined && old !== null && value !== null;
      merged[key] = isSettled ? part.settle?.(value, old) : value;
      continue;
    }
    isRead = true;
    const problems = (cleanTexts(answer.problems ?? []) as string[]).slice(0, 5);
    const isBlindAsBefore = JSON.stringify(before?.now?.partial?.[key]) === JSON.stringify(problems);
    const { items, kept } = mergeList(part, value as unknown[], old as object[] | undefined, {
      isBlind: answer.problems === undefined ? 'no' : isBlindAsBefore ? 'as before' : 'in another way',
      keptBefore: before?.now?.kept?.[key] ?? [],
      canMiss: answer.canMiss,
    });
    merged[key] = items.slice(0, mostItems);
    if (items.length > mostItems) problems.push(cutListProblem);
    if (problems.length > 0) notes.partial[key] = problems;
    if (kept.length > 0) notes.kept[key] = kept;
  }
  const present = Object.entries(notes).filter(([, byKey]) => Object.keys(byKey).length > 0);
  if (present.length > 0) merged.now = Object.fromEntries(present);
  return { data: merged, isRead };
}

/** Keeps each section of an audit as a new version when something in it changed. A fault in one costs only that one. */
export function saveSystemDetails(transaction: Transaction, machineId: string, sections: SectionAnswers, seenAt: Date) {
  for (const section of systemSections) {
    const answers = sections[section];
    if (!answers) continue;
    try {
      transaction.transaction((inner) => saveSection(inner, { machineId, section, answers, answeredAt: seenAt }));
    } catch (error) {
      writeLog('error', 'A section of the system details could not be saved', {
        machineId,
        section,
        error: describeError(error),
      });
    }
  }
}

function saveSection(
  transaction: Transaction,
  {
    machineId,
    section,
    answers,
    answeredAt,
  }: { machineId: string; section: SystemSection; answers: Record<string, PartAnswer | undefined>; answeredAt: Date },
) {
  const ofSection = and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, section));
  const [latest, previous] = transaction
    .select()
    .from(systemDetails)
    .where(ofSection)
    .orderBy(desc(systemDetails.firstSeenAt))
    .limit(2)
    .all();
  let seenAt = answeredAt;
  if (latest && seenAt < latest.lastSeenAt) {
    // An answer that was overtaken by a newer one.
    if (latest.lastSeenAt.getTime() <= Date.now()) return;
    // The clock was wrong when that one was saved. The versions stay in their order.
    seenAt = new Date(latest.lastSeenAt.getTime() + 1);
  }
  const { data, isRead } = mergeSection(section, answers, latest && asData(latest), seenAt);
  // A section that was never read has no row, so that the page does not call it read.
  if (!latest && (!isRead || Object.keys(data).length === 0)) return;
  const values = { data: data as JsonValue, hash: hashSection(data) };
  const change = (id: string, changed: Partial<StoredVersion>) =>
    transaction.update(systemDetails).set(changed).where(eq(systemDetails.id, id)).run();

  // Most of the time nothing at all is different, and some lists are long.
  const newData = JSON.stringify(latest?.data) === JSON.stringify(data) ? {} : { data: values.data };
  if (latest && !isRead) {
    // Only why it could not be read.
    if (newData.data) change(latest.id, newData);
    return;
  }
  if (latest?.hash === values.hash) {
    change(latest.id, { ...newData, lastSeenAt: seenAt });
    return;
  }
  const next = stripChanging(data);
  const shorten = (older: SectionData) => shortenVersion(older, next) as JsonValue;
  if (latest && latest.firstSeenAt.getTime() === seenAt.getTime()) {
    // The same answer again, read by a newer version of Fleet that takes more from it.
    const older = previous && restoreVersion(asData(previous), stripChanging(asData(latest)));
    if (previous && previous.hash === values.hash) {
      transaction.delete(systemDetails).where(eq(systemDetails.id, latest.id)).run();
      change(previous.id, { data: values.data, lastSeenAt: seenAt });
      return;
    }
    change(latest.id, { ...values, lastSeenAt: seenAt });
    if (previous && older) change(previous.id, { data: shorten(older) });
    return;
  }
  if (latest) change(latest.id, { data: shorten(stripChanging(asData(latest))) });
  transaction
    .insert(systemDetails)
    .values({ machineId, section, ...values, firstSeenAt: seenAt, lastSeenAt: seenAt })
    .run();
  removeExcess(transaction, ofSection);
}

const asData = ({ data }: Pick<StoredVersion, 'data'>) => data as SectionData;

/** Removes the oldest versions of a section whose history has become too large. */
function removeExcess(transaction: Transaction, ofSection: ReturnType<typeof and>) {
  const versions = transaction
    .select({ id: systemDetails.id, size: sql<number>`octet_length(${systemDetails.data})` })
    .from(systemDetails)
    .where(ofSection)
    .orderBy(desc(systemDetails.firstSeenAt))
    .all()
    // The present one always stays.
    .slice(1);
  let total = 0;
  const excess = versions.filter(({ size }) => (total += size) > mostHistoryBytes);
  if (excess.length === 0) return;
  transaction
    .delete(systemDetails)
    .where(
      inArray(
        systemDetails.id,
        excess.map(({ id }) => id),
      ),
    )
    .run();
}

/**
 * Removes the versions of a machine that were replaced more than a year ago, so that the state of any day in the last year is known. The
 * present one of each section always stays.
 */
export function removeOldVersions(transaction: Transaction, machineId: string, now: Date) {
  const oldestKept = now.getTime() - keptMilliseconds;
  transaction
    .delete(systemDetails)
    .where(
      and(
        eq(systemDetails.machineId, machineId),
        // With the names written out: Drizzle leaves out that of the table here, and then both sides are the inner one.
        sql`exists (select 1 from system_details as newer where newer.machine_id = system_details.machine_id
          and newer.section = system_details.section and newer.first_seen_at > system_details.first_seen_at
          and newer.first_seen_at < ${oldestKept})`,
      ),
    )
    .run();
}
