import { and, desc, eq, gte, max, sql } from 'drizzle-orm';
import { systemSections, systemSectionTitles, type SystemSection } from '../../shared';
import type { Reader } from '../database/connection';
import { systemDetails } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { compareVersions, completeFirst, type Difference } from './compareVersions';
import { addDays, dayOf, endOfDay, startOfDay } from './dayBounds';
import { describeData } from './describeData';
import { sectionParts } from './parts';
import { restoreVersion, stripChanging, type SectionData } from './versions';

const defaultDays = 7;
const mostChanges = 500;

const isOf = (machineId: string, section: SystemSection) =>
  and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, section));

/** Which sections of a machine are known, and when each was read and changed. Without what is in them. */
export function readSystemOverview(database: Reader, machineId: string) {
  const rows = new Map(
    database
      .select({
        section: systemDetails.section,
        firstReadAt: sql<number>`min(${systemDetails.firstSeenAt})`,
        changedAt: sql<number>`max(${systemDetails.firstSeenAt})`,
        seenAt: max(systemDetails.lastSeenAt),
      })
      .from(systemDetails)
      .where(eq(systemDetails.machineId, machineId))
      .groupBy(systemDetails.section)
      .all()
      .map((row) => [row.section, row]),
  );
  return systemSections.map((section) => {
    const row = rows.get(section);
    return {
      section,
      title: systemSectionTitles[section],
      /** Null when it was never read. */
      seenAt: row?.seenAt ? formatMoment(row.seenAt) : null,
      /** Null when it is still as it was when Fleet read it for the first time. */
      changedAt: row && row.changedAt !== row.firstReadAt ? formatMoment(new Date(row.changedAt)) : null,
    };
  });
}
export type SystemOverview = ReturnType<typeof readSystemOverview>;

interface Version {
  data: SectionData;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** The versions back to the one that was there at this moment, or to the first one, oldest first. */
function listVersions(database: Reader, machineId: string, section: SystemSection, since: Date): Version[] {
  const start = database
    .select({ firstSeenAt: max(systemDetails.firstSeenAt) })
    .from(systemDetails)
    .where(and(isOf(machineId, section), sql`${systemDetails.firstSeenAt} <= ${since.getTime()}`))
    .get()?.firstSeenAt;
  const rows = database
    .select({
      data: systemDetails.data,
      firstSeenAt: systemDetails.firstSeenAt,
      lastSeenAt: systemDetails.lastSeenAt,
    })
    .from(systemDetails)
    .where(and(isOf(machineId, section), start ? gte(systemDetails.firstSeenAt, start) : undefined))
    .orderBy(desc(systemDetails.firstSeenAt))
    .all();
  const versions: Version[] = [];
  let newer: SectionData = {};
  for (const [index, row] of rows.entries()) {
    const stored = row.data as SectionData;
    // Each older one is stored as what it had in another way than the next.
    newer = index === 0 ? stripChanging(stored) : restoreVersion(stored, newer);
    versions.unshift({ ...row, data: newer });
  }
  return versions;
}

const findAt = (versions: Version[], moment: Date) =>
  versions.findLast(({ firstSeenAt }) => firstSeenAt <= moment) ?? null;

/** One section as it is now, or as it was at the end of a day. Null when it was never read, or not yet on that day. */
export function readSystemSection(
  database: Reader,
  { machineId, section, day }: { machineId: string; section: SystemSection; day?: string | undefined },
  timeZone: string,
) {
  const present = () =>
    database
      .select({ data: systemDetails.data, seenAt: systemDetails.lastSeenAt, firstSeenAt: systemDetails.firstSeenAt })
      .from(systemDetails)
      .where(isOf(machineId, section))
      .orderBy(desc(systemDetails.firstSeenAt))
      .limit(1)
      .get();
  if (day === undefined) {
    const latest = present();
    if (!latest) return null;
    const data = latest.data as SectionData;
    return { ...describeData(section, data), notes: describeNotes(section, data), seenAt: formatMoment(latest.seenAt) };
  }
  const moment = endOfDay(day, timeZone);
  const found = findAt(listVersions(database, machineId, section, moment), moment);
  if (!found) return null;
  return {
    ...describeData(section, found.data),
    notes: [],
    seenAt: formatMoment(found.lastSeenAt < moment ? found.lastSeenAt : moment),
  };
}
export type SystemSectionPage = NonNullable<ReturnType<typeof readSystemSection>>;

/** What the owner has to know about the last reading. */
function describeNotes(section: SystemSection, { now }: SectionData): string[] {
  const titleOf = (key: string) => sectionParts[section][key]?.title ?? key;
  // Several values can come from the same check.
  const unread = new Map<string, string[]>();
  for (const [key, { reason, since }] of Object.entries(now?.unread ?? {})) {
    const problem = `could not be read since ${formatMoment(new Date(since))}: ${reason}`;
    unread.set(problem, [...(unread.get(problem) ?? []), titleOf(key)]);
  }
  return [
    ...[...unread].map(([problem, titles]) => `${titles.join(', ')} ${problem}`),
    ...Object.entries(now?.partial ?? {}).map(
      ([key, problems]) => `${titleOf(key)}: some of it could not be read. ${problems.join('. ')}`,
    ),
  ];
}

export interface SystemChange extends Omit<Difference, 'kind'> {
  section: SystemSection;
  sectionTitle: string;
  /** `returned` is as it was at the beginning, but was different in between. */
  kind: Difference['kind'] | 'returned';
  /** When Fleet saw it. The change itself was at some time after the check before. */
  at: string;
}

/** What is different at the end of the last day compared with the beginning of the first, latest first. */
export function readSystemChanges(
  database: Reader,
  { machineId, from, to }: { machineId: string; from?: string | undefined; to?: string | undefined },
  timeZone: string,
  now = new Date(),
) {
  const lastDay = to ?? dayOf(now, timeZone);
  const firstDay = from ?? addDays(lastDay, -defaultDays);
  const [start, end] = [startOfDay(firstDay, timeZone), endOfDay(lastDay, timeZone)];
  const changes = systemSections
    .flatMap((section) => {
      const versions = listVersions(database, machineId, section, start).filter(({ firstSeenAt }) => firstSeenAt < end);
      return listChanges(section, versions);
    })
    .toSorted((first, second) => second.at.getTime() - first.at.getTime());
  const firstRead = database
    .select({ section: systemDetails.section, at: sql<number>`min(${systemDetails.firstSeenAt})` })
    .from(systemDetails)
    .where(eq(systemDetails.machineId, machineId))
    .groupBy(systemDetails.section)
    .all();
  const late = firstRead.filter(({ at }) => at > start.getTime());
  const lateMoments = [...new Set(late.map(({ at }) => at))].toSorted((first, second) => first - second);
  return {
    from: firstDay,
    to: lastDay,
    changes: changes
      .slice(0, mostChanges)
      .map(({ at, ...change }): SystemChange => ({ ...change, at: formatMoment(at) })),
    total: changes.length,
    /** From when on something is known, if that was later than the beginning. `titles` is null for all that is known. */
    knownSince: lateMoments.map((moment) => {
      const sections = late.filter(({ at }) => at === moment).map(({ section }) => systemSectionTitles[section]);
      return { at: formatMoment(new Date(moment)), titles: sections.length === firstRead.length ? null : sections };
    }),
  };
}
export type SystemChanges = ReturnType<typeof readSystemChanges>;

function listChanges(section: SystemSection, versions: Version[]) {
  const [first] = versions;
  const last = versions.at(-1);
  if (!first || !last) return [];
  const about = { section, sectionTitle: systemSectionTitles[section] };
  const steps = new Map<string, { difference: Difference; at: Date }>();
  for (const [index, version] of versions.entries()) {
    const before = versions[index - 1];
    if (!before) continue;
    for (const difference of compareVersions(section, before.data, version.data)) {
      steps.set(difference.id, { difference, at: version.firstSeenAt });
    }
  }
  const whole = compareVersions(
    section,
    completeFirst(
      section,
      versions.map(({ data }) => data),
    ),
    last.data,
  );
  const isInWhole = new Set(whole.map(({ id }) => id));
  return [
    ...whole.map((difference) => ({
      ...about,
      ...difference,
      at: steps.get(difference.id)?.at ?? last.firstSeenAt,
    })),
    ...[...steps]
      .filter(([id]) => !isInWhole.has(id))
      .map(([, { difference, at }]) => ({ ...about, ...difference, kind: 'returned' as const, at })),
  ];
}
