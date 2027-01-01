import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  auditChecks,
  readAuditCheck,
  type Audit,
  type AuditCheckName,
  type AuditValue,
  type JsonValue,
} from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { diskHealth, job, snapshot, type machine } from '../database/schema';
import { getTimezone } from '../settings';

/** Two sections of `fleet-audit`, each read by a task of its own. */
export type HardwareSection = 'kernel' | 'health';

const hardwareKey = 'hardware';
const dayMilliseconds = 24 * 60 * 60 * 1000;
const changeDays = 7;
const changeMilliseconds = changeDays * dayMilliseconds;
/** A disk that sleeps or a pool that is not there for a while keeps its history for this long. */
export const forgetMilliseconds = 90 * dayMilliseconds;
/** The start of a job and that of a machine are read from two clocks. */
const restartToleranceMilliseconds = 5 * 60 * 1000;

const moment = z.iso.datetime();
const counterSchema = z.object({
  value: z.number(),
  seenAt: moment,
  /** By how much it grew, and when that was seen. Below zero where somebody set it back. */
  changes: z.array(z.object({ at: moment, by: z.number() })),
});
const restartSchema = z.object({ bootId: z.string(), at: moment, wasInOrder: z.boolean().nullable() });
const partKinds = ['disk', 'array', 'pool'] as const;
type PartKind = (typeof partKinds)[number];
const partSchema = z.object({
  kind: z.enum(partKinds),
  /** The same for as long as it is the same thing. */
  reference: z.string(),
  name: z.string(),
  /** The level of an array or the model of a disk. */
  detail: z.string().nullable(),
  /** Only of a disk. */
  serial: z.string().nullable(),
  /** It showed a serious fault when it was seen last. */
  wasFailing: z.boolean(),
  /** `hidden` is there but says nothing now, such as a disk that sleeps. */
  state: z.enum(['present', 'hidden', 'missing']),
  /** The name of a hidden one now. */
  hiddenAs: z.string().nullable(),
});
export type Part = z.infer<typeof partSchema>;
/** A machine that was taken over must not fill the database. */
const mostParts = 300;
const mostSightings = 1000;
const sightingSchema = z.object({
  kind: z.string(),
  subject: z.string().nullable(),
  count: z.number(),
  first_at: moment,
  last_at: moment,
  last_message: z.string(),
});
/** What is known of the messages of the kernel, for a machine that writes too many to read them all at each look. */
const messagesSchema = z.object({
  readAt: moment,
  /** From when on nothing was left out. */
  since: moment,
  /** Without overlap, so that the counts can be added. */
  sightings: z.array(sightingSchema),
});
const sectionSchema = z.object({ seenAt: moment, checks: z.record(z.string(), z.unknown()) });
const snapshotSchema = z.object({
  kernel: sectionSchema.nullable(),
  health: sectionSchema.nullable(),
  counters: z.record(z.string(), counterSchema),
  /** The last start that was seen. */
  bootId: z.string().nullable(),
  /** Those of the last days that Fleet did not start. */
  restarts: z.array(restartSchema),
  /** When a scrub finished last, by pool or filesystem. */
  scrubs: z.record(z.string(), moment),
  /** Every disk that said something about its health, and every array and pool, because one that fails completely is not in the answer at all. */
  parts: z.array(partSchema),
  /** The `reference` of each disk of the last answer, by its name. */
  diskReferences: z.record(z.string(), z.string()),
  messages: messagesSchema.nullable(),
  /** When each check of `fleet-audit` was read last. */
  readAt: z.record(z.string(), moment),
});
export type HardwareSnapshot = z.infer<typeof snapshotSchema>;
export type Restart = z.infer<typeof restartSchema>;

/** What the checks need to know from before. */
export interface HardwareHistory {
  /** By how much a counter grew in the last 7 days. */
  increaseOf: (counter: string) => number;
  restarts: readonly Restart[];
  scrubbedAt: (name: string) => Date | null;
  listParts: (kind: PartKind, state: Part['state']) => Part[];
  /** Whether it is lower than it was. */
  wasSetBack: (counter: string) => boolean;
  referenceOf: (disk: Pick<Disk, 'name'>) => string;
  /** Whether the machine could say this before. For disks: whether one of them said something. */
  wasRead: (check: AuditCheckName) => boolean;
}

const nothingYet: HardwareSnapshot = {
  kernel: null,
  health: null,
  counters: {},
  bootId: null,
  restarts: [],
  scrubs: {},
  parts: [],
  diskReferences: {},
  messages: null,
  readAt: {},
};

type Disk = AuditValue<'health.disks'>[number];
export const diskCounters = ['reallocated', 'pending', 'media_errors'] as const;
export const diskCounter = (reference: string, counter: (typeof diskCounters)[number]) =>
  `disk ${counter} ${reference}`;
export const correctedMemoryCounter = 'memory corrected';

export function readHardwareSnapshot(database: Reader, machineId: string): HardwareSnapshot {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, hardwareKey)))
    .get();
  return snapshotSchema.safeParse(row?.payload).data ?? nothingYet;
}

/** The saved answers in the form of an audit, so that they are read and examined as a new one. */
export const auditOf = (section: HardwareSection, checks: Record<string, unknown>): Audit => ({
  schema_version: 1,
  sections: { [section]: checks },
});

/** The value of one check, or null when the machine did not say it. */
export function valueOf<Name extends AuditCheckName>(audit: Audit, name: Name): AuditValue<Name> | null {
  const answer = readAuditCheck(audit, name);
  return answer.status === 'known' || answer.status === 'partial' ? answer.value : null;
}

/** Whether the program on the machine is new enough to look at the hardware. */
export const hasSection = (audit: Audit, section: HardwareSection) => audit.sections[section] !== undefined;

function count(
  counters: HardwareSnapshot['counters'],
  name: string,
  { value, now, startsAgain = false }: { value: number | null; now: Date; startsAgain?: boolean },
) {
  if (value === null) return;
  const before = counters[name];
  const from = startsAgain ? 0 : before?.value;
  const at = now.toISOString();
  // The first value says nothing about when it grew.
  const by = from === undefined || !before ? 0 : value - from;
  counters[name] = { value, seenAt: at, changes: [...(before?.changes ?? []), ...(by === 0 ? [] : [{ at, by }])] };
}

type PresentPart = Omit<Part, 'kind' | 'state' | 'hiddenAs'>;

/** Compares what is there now with what was seen before. */
function updateParts(
  before: readonly Part[],
  kind: PartKind,
  present: readonly PresentPart[],
  hiddenAs: ReadonlyMap<string, string> = new Map(),
): Part[] {
  const absent = before
    .filter((part) => part.kind === kind && !present.some(({ reference }) => reference === part.reference))
    .map((part): Part => {
      const name = hiddenAs.get(part.reference) ?? null;
      return { ...part, state: name === null ? 'missing' : 'hidden', hiddenAs: name };
    });
  const now = present.map((part): Part => ({ ...part, kind, state: 'present', hiddenAs: null }));
  return [...before.filter((part) => part.kind !== kind), ...now, ...absent].slice(0, mostParts);
}

/** For things with an identifier that they keep. When it could not be read now or before, the name has to do. */
function updateIdentified(
  before: readonly Part[],
  kind: PartKind,
  present: readonly { name: string; identifier: string | null; detail: string | null }[],
): Part[] {
  const known = before.filter((part) => part.kind === kind);
  const isKnownByName = (part: Part) => part.reference === part.name;
  const now = present.map(({ name, identifier, detail }) => {
    const sameName = known.filter((part) => part.name === name);
    const reference =
      identifier ?? (sameName.find(({ state }) => state === 'present') ?? sameName[0])?.reference ?? name;
    return { reference, name, detail, serial: null, wasFailing: true };
  });
  const isIdentifiedNow = (part: Part) =>
    part.kind === kind &&
    isKnownByName(part) &&
    present.some(({ name, identifier }) => name === part.name && identifier !== null);
  return updateParts(
    before.filter((part) => !isIdentifiedNow(part)),
    kind,
    now,
  );
}

/**
 * Finds the known disk that each one is. Its name can change at a start, so the serial number comes first. Some makers give several disks the
 * same one, so each known disk is taken once, and the one with the same name before the others.
 */
function assignReferences(before: readonly Part[], disks: readonly Disk[]): Map<Disk, string> {
  const known = before.filter(({ kind }) => kind === 'disk');
  const references = new Map<Disk, string>();
  const taken = new Set<string>();
  const assign = (isSame: (part: Part, disk: Disk) => boolean) => {
    for (const disk of disks) {
      if (references.has(disk)) continue;
      const fitting = known.filter((part) => !taken.has(part.reference) && isSame(part, disk));
      const part = fitting.find(({ state }) => state !== 'missing') ?? fitting[0];
      if (!part) continue;
      references.set(disk, part.reference);
      taken.add(part.reference);
    }
  };
  const hasSerial = (part: Part, { serial }: Disk) => serial !== null && part.serial === serial;
  const hasName = (part: Part, { name }: Disk) => part.name === name;
  assign((part, disk) => hasSerial(part, disk) && hasName(part, disk));
  assign(hasSerial);
  // A disk that gives no answer can have another serial number here, because Linux says it then and not the disk. One without SMART is more
  // likely another disk that took the name, such as a USB stick.
  assign(
    (part, disk) =>
      hasName(part, disk) &&
      (disk.serial === null || (disk.state === 'unsupported' ? part.serial === null : disk.state !== 'read')),
  );
  const isFree = (reference: string) => !taken.has(reference) && !known.some((part) => part.reference === reference);
  for (const disk of disks) {
    if (references.has(disk)) continue;
    const { serial, name } = disk;
    const reference = serial !== null && isFree(serial) ? serial : serial === null ? name : `${serial} ${name}`;
    references.set(disk, reference);
    taken.add(reference);
  }
  return references;
}

/** Only a whole answer tells that something is gone. */
function findParts(before: readonly Part[], audit: Audit, references: ReadonlyMap<Disk, string>): Part[] {
  let parts = [...before];
  if (readAuditCheck(audit, 'health.disks').status === 'known') {
    const disks = [...references];
    const present = disks
      .filter(([{ state }]) => state === 'read')
      .map(([disk, reference]) => ({
        reference,
        name: disk.name,
        detail: disk.model,
        serial: disk.serial,
        wasFailing:
          disk.health?.passed === false ||
          Boolean(disk.health?.failing.length) ||
          disk.health?.self_test.last?.result === 'failed',
      }));
    const silent = disks.filter(([{ state }]) => state !== 'read');
    parts = updateParts(parts, 'disk', present, new Map(silent.map(([{ name }, reference]) => [reference, name])));
  }
  const arrays = readAuditCheck(audit, 'health.arrays');
  if (arrays.status === 'known') {
    parts = updateIdentified(
      parts,
      'array',
      arrays.value.map(({ name, identifier, level }) => ({ name, identifier, detail: level })),
    );
  }
  const filesystems = readAuditCheck(audit, 'kernel.filesystem_errors');
  if (filesystems.status === 'known') {
    parts = updateIdentified(
      parts,
      'pool',
      filesystems.value
        .filter(({ type }) => type === 'zfs')
        .map(({ name, identifier }) => ({ name, identifier, detail: null })),
    );
  }
  return parts;
}

type Messages = NonNullable<HardwareSnapshot['messages']>;
type Sighting = Messages['sightings'][number];
const isSameMessage = (first: Pick<Sighting, 'kind' | 'subject'>, second: Pick<Sighting, 'kind' | 'subject'>) =>
  first.kind === second.kind && first.subject === second.subject;

/** Adds what a look read to what those before saw. */
function addMessages(before: Messages | null, audit: Audit, now: Date): Messages | null {
  const current = valueOf(audit, 'kernel.messages');
  const reading = valueOf(audit, 'kernel.messages_read');
  if (!current || !reading) return before;
  const readAt = now.toISOString();
  const { since } = reading;
  const isOlder = (first: string, second: string) => new Date(first) < new Date(second);
  const older = (before?.sightings ?? []).flatMap((sighting) => {
    if (now.getTime() - new Date(sighting.last_at).getTime() >= changeMilliseconds) return [];
    if (isOlder(sighting.last_at, since)) return [sighting];
    if (!isOlder(sighting.first_at, since)) return [];
    // This look read a part of them again. The first one is older for certain.
    const again = current.find((message) => isSameMessage(message, sighting))?.count ?? 0;
    return [{ ...sighting, count: Math.max(1, sighting.count - again), last_at: sighting.first_at }];
  });
  const isConnected = before !== null && !isOlder(before.readAt, since);
  const start = isConnected && isOlder(before.since, since) ? before.since : since;
  const sightings = [...current, ...older];
  const isWhole = reading.has_all_kinds && sightings.length <= mostSightings;
  return { readAt, since: isWhole ? start : readAt, sightings: sightings.slice(0, mostSightings) };
}

/**
 * A machine with very many messages is not read back for 7 days. What the looks before saw then stands for the rest. As long as they left out
 * a time of these days, the answer stays one that is not whole.
 */
function completeMessages(audit: Audit, messages: Messages | null, now: Date): Audit {
  const answer = readAuditCheck(audit, 'kernel.messages');
  if (answer.status !== 'partial' || !messages) return audit;
  const merged: Sighting[] = [];
  for (const sighting of messages.sightings) {
    const index = merged.findIndex((message) => isSameMessage(message, sighting));
    const newest = merged[index];
    // The newest comes first.
    if (newest) {
      merged[index] = { ...newest, count: newest.count + sighting.count, first_at: sighting.first_at };
    } else merged.push(sighting);
  }
  const isWhole = now.getTime() - new Date(messages.since).getTime() >= changeMilliseconds;
  const completed = isWhole
    ? { status: 'known', value: merged }
    : { status: 'partial', value: merged, problems: answer.problems };
  return {
    ...audit,
    sections: { ...audit.sections, kernel: { ...audit.sections.kernel, messages: completed } },
  };
}

/** Every job on a machine can restart it. */
const hasJobAt = (database: Reader, machineId: string, at: Date) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.machineId, machineId),
          lte(job.startedAt, new Date(at.getTime() + restartToleranceMilliseconds)),
          or(isNull(job.finishedAt), gte(job.finishedAt, new Date(at.getTime() - restartToleranceMilliseconds))),
        ),
      )
      .get(),
  );

/** When the machine started, by the clock of Fleet. That of the machine can be wrong. */
function findStart({ generated_at: generatedAt }: Audit, startedAt: string, now: Date): Date {
  const age = generatedAt ? new Date(generatedAt).getTime() - new Date(startedAt).getTime() : NaN;
  return age >= 0 ? new Date(now.getTime() - age) : new Date(startedAt);
}

const isCheckName = (name: string): name is AuditCheckName => name in auditChecks;

/** Adds a new answer to what is known from before. */
function addSection(
  database: Reader,
  { id: machineId, alwaysOn }: Pick<typeof machine.$inferSelect, 'id' | 'alwaysOn'>,
  section: HardwareSection,
  { audit: answer, now }: { audit: Audit; now: Date },
): HardwareSnapshot {
  const before = readHardwareSnapshot(database, machineId);
  const messages = addMessages(before.messages, answer, now);
  const audit = completeMessages(answer, messages, now);
  const counters = { ...before.counters };
  const scrubs = { ...before.scrubs };
  const boot = valueOf(audit, 'kernel.boot');
  const hasRestarted = boot !== null && before.bootId !== null && boot.id !== before.bootId;

  const memory = valueOf(audit, 'kernel.memory_errors');
  // The kernel counts from zero after each start.
  count(counters, correctedMemoryCounter, { value: memory?.corrected ?? null, now, startsAgain: hasRestarted });
  const disks = valueOf(audit, 'health.disks')?.slice(0, mostParts);
  const references = assignReferences(before.parts, disks ?? []);
  for (const [disk, reference] of references) {
    for (const counter of diskCounters) {
      count(counters, diskCounter(reference, counter), {
        value: disk.health?.[counter] ?? null,
        now,
      });
    }
  }
  for (const { name, finished_at: finishedAt } of valueOf(audit, 'health.scrubs') ?? []) {
    if (finishedAt) scrubs[name] = finishedAt;
  }

  const restarts = [...before.restarts];
  if (hasRestarted && alwaysOn) {
    const at = findStart(audit, boot.started_at, now);
    if (!hasJobAt(database, machineId, at)) {
      restarts.push({ bootId: boot.id, at: at.toISOString(), wasInOrder: boot.stopped_in_order });
    }
  }
  const isWithin = (at: string, milliseconds: number) => now.getTime() - new Date(at).getTime() < milliseconds;
  return {
    ...before,
    [section]: { seenAt: now.toISOString(), checks: audit.sections[section] ?? {} },
    counters: Object.fromEntries(
      Object.entries(counters)
        .filter(([, { seenAt }]) => isWithin(seenAt, forgetMilliseconds))
        .map(([name, entry]) => [
          name,
          { ...entry, changes: entry.changes.filter(({ at }) => isWithin(at, changeMilliseconds)) },
        ]),
    ),
    bootId: boot?.id ?? before.bootId,
    restarts: restarts.filter(({ at }) => isWithin(at, changeMilliseconds)),
    scrubs: Object.fromEntries(Object.entries(scrubs).filter(([, at]) => isWithin(at, forgetMilliseconds))),
    parts: findParts(before.parts, audit, references),
    diskReferences: disks
      ? Object.fromEntries([...references].map(([{ name }, reference]) => [name, reference]))
      : before.diskReferences,
    messages,
    readAt: {
      ...Object.fromEntries(Object.entries(before.readAt).filter(([, at]) => isWithin(at, forgetMilliseconds))),
      ...Object.fromEntries(
        Object.keys(audit.sections[section] ?? {})
          .map((check) => `${section}.${check}`)
          .filter(isCheckName)
          .filter((name) => valueOf(audit, name) !== null)
          .map((name) => [name, now.toISOString()]),
      ),
    },
  };
}

/** A machine chooses the names, and one such as `constructor` is there in every object. */
export const findScrub = (scrubs: HardwareSnapshot['scrubs'], name: string) =>
  Object.hasOwn(scrubs, name) ? scrubs[name] : undefined;

export const describeHistory = ({
  counters,
  restarts,
  scrubs,
  parts,
  diskReferences,
  readAt,
}: HardwareSnapshot): HardwareHistory => ({
  increaseOf: (counter) => (counters[counter]?.changes ?? []).reduce((sum, { by }) => sum + Math.max(0, by), 0),
  wasSetBack: (counter) => (counters[counter]?.changes ?? []).some(({ by }) => by < 0),
  restarts,
  scrubbedAt: (name) => {
    const at = findScrub(scrubs, name);
    return at ? new Date(at) : null;
  },
  listParts: (kind, state) => parts.filter((part) => part.kind === kind && part.state === state),
  referenceOf: ({ name }) => (Object.hasOwn(diskReferences, name) && diskReferences[name]) || name,
  wasRead: (check) =>
    readAt[check] !== undefined && (check !== 'health.disks' || parts.some(({ kind }) => kind === 'disk')),
});

/** In the timezone of Fleet, as `YYYY-MM-DD`. */
const dayOf = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: getTimezone(), dateStyle: 'short' }).format(now);

/** Keeps one row for each disk and day. The last look of a day counts. */
function saveDisks(transaction: Transaction, machineId: string, audit: Audit, now: Date) {
  for (const { name, serial, model, kind, health } of valueOf(audit, 'health.disks') ?? []) {
    if (!health) continue;
    const { last } = health.self_test;
    const values = {
      model,
      kind,
      smartOk: health.passed ?? null,
      wearPercent: health.wear_percent,
      mediaErrors: health.media_errors,
      reallocated: health.reallocated,
      pendingSectors: health.pending,
      temperatureC: health.temperature,
      powerOnHours: health.power_on_hours,
      errorLogCount: health.error_log_count,
      lastSelfTest: last && { kind: last.kind, result: last.result, powerOnHours: last.power_on_hours },
      checkedAt: now,
    };
    transaction
      .insert(diskHealth)
      .values({ machineId, device: name, serial: serial ?? '', checkedOn: dayOf(now), ...values })
      .onConflictDoUpdate({
        target: [diskHealth.machineId, diskHealth.device, diskHealth.serial, diskHealth.checkedOn],
        set: values,
      })
      .run();
  }
}

/** Saves a new answer, and gives it with what the checks need to judge it. */
export function saveHardware(
  transaction: Transaction,
  target: Pick<typeof machine.$inferSelect, 'id' | 'alwaysOn'>,
  section: HardwareSection,
  answer: { audit: Audit; now: Date },
): { hardware: HardwareHistory; audit: Audit } {
  const saved = addSection(transaction, target, section, answer);
  // Every field is JSON already.
  const values = { payload: saved as unknown as JsonValue, fetchedAt: answer.now };
  transaction
    .insert(snapshot)
    .values({ machineId: target.id, integration: hardwareKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
  if (section === 'health') saveDisks(transaction, target.id, answer.audit, answer.now);
  return { hardware: describeHistory(saved), audit: auditOf(section, saved[section]?.checks ?? {}) };
}
