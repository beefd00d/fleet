import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  auditChecks,
  journalCursor,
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
const forgetMilliseconds = 90 * dayMilliseconds;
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
  /** The serial number of a disk, the UUID of an array or the GUID of a pool. */
  identifier: z.string().nullable(),
  /** The level of an array or the model of a disk. */
  detail: z.string().nullable(),
  /** It showed a serious fault when it was seen last. */
  wasFailing: z.boolean(),
  /**
   * `hidden` is there but says nothing now, such as a disk that sleeps. `unclear` was not found, but something is there that does not say
   * which one it is.
   */
  state: z.enum(['present', 'hidden', 'unclear', 'missing']),
  /** The name of a hidden one now. */
  hiddenAs: z.string().nullable(),
});
export type Part = z.infer<typeof partSchema>;
/** A machine that was taken over must not fill the database. */
const mostParts = 300;
const mostSightings = 3000;
/** After a flood of messages, a few looks reach the end again. */
const longBehindMilliseconds = 6 * 60 * 60 * 1000;
const sightingSchema = auditChecks['kernel.messages'].element;
const spanSchema = z.object({ since: moment, until: moment });
/** What is known of the messages of the kernel. All moments in it are of the clock of the machine. */
const kernelLogSchema = z.object({
  /** The position in the journal up to which everything was read. Saved together with what was read, so nothing counts twice or is left out. */
  cursor: journalCursor.nullable(),
  until: moment,
  /** Since when the looks do not reach the end of the journal. */
  behindSince: moment.nullable(),
  lookedAt: moment,
  /** What was gone from the journal before Fleet read it. */
  lost: z.array(spanSchema),
  sightings: z.array(sightingSchema),
  /** Of looks before a new beginning, until the looks after it come to the same messages. They are not added, because those count them too. */
  toReadAgain: z.array(sightingSchema),
});
type KernelLog = z.infer<typeof kernelLogSchema>;
const sectionSchema = z.object({ seenAt: moment, checks: z.record(z.string(), z.unknown()) });
const snapshotSchema = z.object({
  kernel: sectionSchema.nullable(),
  health: sectionSchema.nullable(),
  counters: z.record(z.string(), counterSchema),
  /** The last start that was seen. */
  bootId: z.string().nullable(),
  /** Those of the last days that Fleet did not start. */
  restarts: z.array(restartSchema),
  /** When a scrub finished last, by the reference of a pool or the place of a filesystem. */
  scrubs: z.record(z.string(), moment),
  /** Every disk that said something about its health, and every array and pool, because one that fails completely is not in the answer at all. */
  parts: z.array(partSchema),
  /** The `reference` of each thing in the last answer, by its name. */
  references: z.record(z.enum(partKinds), z.record(z.string(), z.string())),
  /** Disks that give no answer and that are none of the known ones. */
  strangers: z.array(z.string()),
  kernelLog: kernelLogSchema.nullable(),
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
  scrubbedAt: (scrub: Pick<AuditValue<'health.scrubs'>[number], 'name' | 'type'>) => Date | null;
  listParts: (kind: PartKind, state: Part['state']) => Part[];
  /** Whether it is lower than it was. */
  wasSetBack: (counter: string) => boolean;
  referenceOf: (kind: PartKind, name: string) => string;
  /** Whether more than one disk has its serial number. */
  hasTwin: (part: Part) => boolean;
  /** Whether the machine could say this before. For disks: whether one of them said something. */
  wasRead: (check: AuditCheckName) => boolean;
  /** What is not read of the messages of the kernel. */
  unread: { lost: readonly z.infer<typeof spanSchema>[]; after: string | null; isBehindForLong: boolean };
}

const nothingYet: HardwareSnapshot = {
  kernel: null,
  health: null,
  counters: {},
  bootId: null,
  restarts: [],
  scrubs: {},
  parts: [],
  references: { disk: {}, array: {}, pool: {} },
  strangers: [],
  kernelLog: null,
  readAt: {},
};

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

/** Something in an answer that can be one of the known parts. */
interface Thing extends Pick<Part, 'name' | 'identifier' | 'detail' | 'wasFailing'> {
  /** It is there, but gives no answer. */
  isSilent: boolean;
  /** Nobody knows whether `identifier` is the one that it had before. */
  isDoubtful: boolean;
}

/**
 * Finds the known part that each thing is. The name can change at a start, so the identifier comes first. Some makers give several disks the
 * same serial number, so each part is taken only once, and the one with the same name before the others.
 */
function assignReferences(known: readonly Part[], things: readonly Thing[]): Map<Thing, string> {
  const references = new Map<Thing, string>();
  const taken = new Set<string>();
  const assign = (isSame: (part: Part, thing: Thing) => boolean) => {
    for (const thing of things) {
      if (references.has(thing)) continue;
      const fitting = known.filter((part) => !taken.has(part.reference) && isSame(part, thing));
      const part = fitting.find(({ state }) => state !== 'missing') ?? fitting[0];
      if (!part) continue;
      references.set(thing, part.reference);
      taken.add(part.reference);
    }
  };
  const hasIdentifier = (part: Part, { identifier }: Thing) => identifier !== null && part.identifier === identifier;
  const hasName = (part: Part, { name }: Thing) => part.name === name;
  assign((part, thing) => hasIdentifier(part, thing) && hasName(part, thing));
  assign(hasIdentifier);
  assign((part, thing) => hasName(part, thing) && (part.identifier === null || thing.identifier === null));
  const isFree = (reference: string) => !taken.has(reference) && !known.some((part) => part.reference === reference);
  for (const thing of things) {
    if (references.has(thing)) continue;
    const { identifier, name } = thing;
    const first = identifier ?? name;
    let reference = first;
    for (let number = 1; !isFree(reference); number += 1) {
      reference = number === 1 ? `${first} ${name}` : `${first} ${name} ${number}`;
    }
    references.set(thing, reference);
    taken.add(reference);
  }
  return references;
}

interface Found {
  parts: Part[];
  references: Record<string, string>;
  strangers: string[];
}

/** Compares what is there now with what was seen before. Only a whole answer tells that something is gone. */
function findParts(
  before: readonly Part[],
  kind: PartKind,
  things: readonly Thing[],
  { isWhole, strangers = [] }: { isWhole: boolean; strangers?: readonly string[] },
): Found {
  const known = before.filter((part) => part.kind === kind);
  const references = assignReferences(known, things);
  const isKnown = (reference: string) => known.some((part) => part.reference === reference);
  const found = [...references].map(([thing, reference]) => ({ thing, reference }));
  const unidentified = found.filter(({ thing, reference }) => thing.isDoubtful && !isKnown(reference));
  const unmatched = known.filter(
    (part) => part.state !== 'missing' && !found.some(({ reference }) => reference === part.reference),
  );
  const nameOf = ({ thing }: (typeof found)[number]) => thing.identifier ?? thing.name;
  // One that was there beside all known ones is none of them.
  const candidates = unidentified.filter((entry) => !strangers.includes(nameOf(entry)));
  const [candidate] = candidates;
  const [lost] = unmatched;
  // Only one is missing and only one does not say which it is.
  if (candidate && lost && candidates.length === 1 && unmatched.length === 1 && !candidate.thing.isSilent) {
    candidate.reference = lost.reference;
    unmatched.pop();
    candidates.pop();
  }
  const isUnclear = unmatched.length > 0 && candidates.length > 0;
  const now = found.flatMap(({ thing, reference }): Part[] => {
    const part = known.find((entry) => entry.reference === reference);
    if (thing.isSilent) return part ? [{ ...part, state: 'hidden', hiddenAs: thing.name }] : [];
    if (!part && isUnclear && candidates.some((entry) => entry.reference === reference)) return [];
    const { name, detail, wasFailing } = thing;
    const identifier = thing.identifier ?? part?.identifier ?? null;
    return [{ kind, reference, name, detail, identifier, wasFailing, state: 'present', hiddenAs: null }];
  });
  const absent = known
    .filter((part) => !now.some(({ reference }) => reference === part.reference))
    .map((part): Part => {
      const state = part.state !== 'missing' && isUnclear ? 'unclear' : 'missing';
      // Any disk of a group with one serial number can be the one that is gone.
      const wasFailing =
        part.wasFailing ||
        (part.identifier !== null && known.some((other) => other.identifier === part.identifier && other.wasFailing));
      return { ...part, state, wasFailing, hiddenAs: null };
    });
  return {
    parts: isWhole
      ? [...before.filter((part) => part.kind !== kind), ...now, ...absent].slice(0, mostParts)
      : [...before],
    references: Object.fromEntries(found.map(({ thing, reference }) => [thing.name, reference])),
    strangers: isUnclear || !isWhole ? [...strangers] : unidentified.map(nameOf),
  };
}

/** What one answer says about disks, arrays and pools. */
function addParts(
  before: HardwareSnapshot,
  audit: Audit,
): Pick<HardwareSnapshot, 'parts' | 'references' | 'strangers'> {
  let { parts, strangers } = before;
  const references = { ...before.references };
  const add = (kind: PartKind, name: AuditCheckName, things: Thing[] | undefined) => {
    if (!things) return;
    const isWhole = readAuditCheck(audit, name).status === 'known';
    const found = findParts(parts, kind, things.slice(0, mostParts), {
      isWhole,
      ...(kind === 'disk' && { strangers }),
    });
    parts = found.parts;
    references[kind] = found.references;
    if (kind === 'disk') strangers = found.strangers;
  };
  add(
    'disk',
    'health.disks',
    valueOf(audit, 'health.disks')?.map(({ name, serial, model, state, health }) => ({
      name,
      identifier: serial,
      detail: model,
      wasFailing:
        health?.passed === false || Boolean(health?.failing.length) || health?.self_test.last?.result === 'failed',
      isSilent: state !== 'read',
      // Linux says the serial number then and not the disk, and it can be another one. One without SMART was never one of the known disks.
      isDoubtful: state !== 'read' && state !== 'unsupported',
    })),
  );
  const describeIdentified = ({ name, identifier }: Pick<Thing, 'name' | 'identifier'>, detail: string | null) => ({
    name,
    identifier,
    detail,
    wasFailing: true,
    isSilent: false,
    isDoubtful: identifier === null,
  });
  add(
    'array',
    'health.arrays',
    valueOf(audit, 'health.arrays')?.map((array) => describeIdentified(array, array.level)),
  );
  add(
    'pool',
    'kernel.filesystem_errors',
    valueOf(audit, 'kernel.filesystem_errors')
      ?.filter(({ type }) => type === 'zfs')
      .map((pool) => describeIdentified(pool, null)),
  );
  return { parts, references, strangers };
}

type Sighting = KernelLog['sightings'][number];
type Look = AuditValue<'kernel.log'>[number];
const isOlder = (first: string, second: string) => new Date(first) < new Date(second);
const isSameMessage = (first: Sighting, second: Sighting) =>
  first.kind === second.kind && first.subject === second.subject;
/** Each entry of `sightings` adds its count, and the newest text counts. */
function addUp(sightings: readonly Sighting[], keyOf: (sighting: Sighting) => string): Sighting[] {
  const sums = new Map<string, Sighting>();
  for (const sighting of sightings) {
    const key = keyOf(sighting);
    const sum = sums.get(key);
    const newest = sum && isOlder(sighting.last_at, sum.last_at) ? sum : sighting;
    sums.set(key, {
      ...newest,
      count: sighting.count + (sum?.count ?? 0),
      first_at: sum && isOlder(sum.first_at, sighting.first_at) ? sum.first_at : sighting.first_at,
    });
  }
  return [...sums.values()].sort((first, second) => (isOlder(first.last_at, second.last_at) ? 1 : -1));
}

/** The looks that Fleet does not know yet. */
function findNewLooks(before: KernelLog | null, looks: readonly Look[]): readonly Look[] {
  if (!before) return looks;
  const last = looks.at(-1);
  // The result of the central machine can be read twice.
  if (last?.cursor === before.cursor && last.until === before.until) return [];
  if (!before.cursor) return looks;
  const same = looks.findLastIndex(({ cursor }) => cursor === before.cursor);
  if (same >= 0) return looks.slice(same + 1);
  const next = looks.findIndex(({ after }) => after === before.cursor || after === null);
  if (next >= 0) return looks.slice(next);
  // Fleet did not read for so long that the looks between are not kept any more.
  const later = looks.findIndex(({ since }) => !isOlder(since, before.until));
  return later < 0 ? [] : looks.slice(later);
}

/** A look that began anew reads again what is still in the journal. */
function dropReadAgain(sightings: readonly Sighting[], { first_at: firstAt, messages }: Look): Sighting[] {
  if (firstAt === null) return [...sightings];
  return sightings.flatMap((sighting) => {
    if (isOlder(sighting.last_at, firstAt)) return [sighting];
    if (!isOlder(sighting.first_at, firstAt)) return [];
    const again = messages.find((message) => isSameMessage(message, sighting))?.count ?? 0;
    return sighting.count > again ? [{ ...sighting, count: sighting.count - again }] : [];
  });
}

/** Adds the looks of an answer to what those before found. */
function addKernelLog(before: HardwareSnapshot, audit: Audit, now: string): KernelLog | null {
  const looks = valueOf(audit, 'kernel.log') ?? [];
  const isRecent = (at: string) => new Date(now).getTime() - new Date(at).getTime() < changeMilliseconds;
  // What is writable again is no longer stopped by what earlier looks read. A new message of this one still counts.
  const isWritableAgain = findRepairedDevices(before, audit);
  const isOver = ({ kind, subject }: Sighting) => kind === 'filesystem_stopped' && isWritableAgain.has(subject);
  let log = before.kernelLog && {
    ...before.kernelLog,
    sightings: before.kernelLog.sightings.filter((sighting) => !isOver(sighting)),
    toReadAgain: before.kernelLog.toReadAgain.filter((sighting) => !isOver(sighting)),
  };
  for (const look of findNewLooks(log, looks)) {
    const isAnew = look.after === null;
    const kept: Sighting[] = isAnew ? dropReadAgain(log?.sightings ?? [], look) : (log?.sightings ?? []);
    const lost = [...(log?.lost ?? [])];
    const isStillClosed = ({ kind, subject }: Sighting) =>
      kind !== 'filesystem_stopped' || !look.mounted.includes(subject);
    const toReadAgain: Sighting[] = look.is_behind
      ? [...(log?.toReadAgain ?? []), ...(isAnew ? (log?.sightings ?? []) : [])].filter(
          (sighting) => !isOlder(sighting.last_at, look.until) && isStillClosed(sighting),
        )
      : [];
    const oldest = look.first_at ?? look.until;
    if (isAnew && look.lost_since && isOlder(look.lost_since, oldest)) {
      lost.push({ since: look.lost_since, until: oldest });
    } else if (log?.cursor && !isAnew && look.after !== log.cursor && isOlder(log.until, look.since)) {
      lost.push({ since: log.until, until: look.since });
    } else if (!log && !isAnew) {
      const start = new Date(new Date(now).getTime() - changeMilliseconds).toISOString();
      if (isOlder(start, look.since)) lost.push({ since: start, until: look.since });
    }
    log = {
      cursor: look.cursor,
      until: look.until,
      behindSince: log?.behindSince ?? null,
      lookedAt: now,
      lost,
      sightings: [...kept.filter(isStillClosed), ...look.messages],
      toReadAgain,
    };
  }
  if (!log) return null;
  const last = looks.at(-1);
  if (last && last.cursor === log.cursor) {
    log = { ...log, until: last.until, behindSince: last.is_behind ? (log.behindSince ?? now) : null };
  }
  const startedAt = valueOf(audit, 'kernel.boot')?.started_at;
  const isCurrent = (sighting: Sighting) =>
    sighting.kind === 'filesystem_stopped'
      ? // It stays stopped until it is mounted again, however long that takes.
        !(startedAt && isOlder(sighting.last_at, startedAt))
      : isRecent(sighting.last_at);
  return {
    ...log,
    lookedAt: now,
    lost: log.lost.filter(({ until }) => isRecent(until)),
    // One entry for each day is enough to forget them in time.
    sightings: addUp(log.sightings.filter(isCurrent), ({ kind, subject, last_at: lastAt }) =>
      JSON.stringify([kind, subject, lastAt.slice(0, 'YYYY-MM-DD'.length)]),
    ).slice(0, mostSightings),
    toReadAgain: log.toReadAgain.filter(isCurrent).slice(0, mostSightings),
  };
}

/** The messages of all looks, each once. */
function listMessages({ sightings, toReadAgain }: KernelLog): Sighting[] {
  const keyOf = ({ kind, subject }: Sighting) => JSON.stringify([kind, subject]);
  const again = addUp(toReadAgain, keyOf);
  const messages = addUp(sightings, keyOf).map(
    (message) => again.find((old) => isSameMessage(old, message) && old.count > message.count) ?? message,
  );
  return [...messages, ...again.filter((old) => !messages.some((message) => isSameMessage(message, old)))];
}

/** Devices whose mounts all showed that they could not be written to at the last look, and do not show it any more. */
function findRepairedDevices(before: HardwareSnapshot, audit: Audit): Set<string | null> {
  const old = before.kernel && valueOf(auditOf('kernel', before.kernel.checks), 'kernel.mounts');
  const current = valueOf(audit, 'kernel.mounts');
  if (!old || !current) return new Set();
  const isClosed = (mount: (typeof current)[number]) => mount.is_read_only || mount.is_stopped;
  const closed = old.filter(isClosed).map(({ device }) => device);
  return new Set(
    closed.filter(
      (device) =>
        current.some((mount) => mount.device === device) &&
        !current.some((mount) => mount.device === device && isClosed(mount)),
    ),
  );
}

/** The checks judge the messages of all looks. When this one could not read them, what is known stays, with the reason. */
function withMessages(audit: Audit, log: KernelLog | null): Audit {
  const kernel = audit.sections.kernel;
  if (!kernel) return audit;
  const answer = readAuditCheck(audit, 'kernel.log');
  const value = log && listMessages(log);
  const problems = {
    partial: () => (answer.status === 'partial' ? answer.problems : []),
    unknown: () => [answer.status === 'unknown' ? answer.reason : ''],
    absent: () => ['not on this machine any more'],
    missing: () => ['not known to the fleet-audit of this machine'],
  };
  const messages =
    value === null
      ? kernel.log
      : answer.status === 'known'
        ? { status: 'known', value }
        : { status: 'partial', value, problems: problems[answer.status]() };
  const { messages: _, ...rest } = kernel;
  return {
    ...audit,
    sections: { ...audit.sections, kernel: { ...rest, ...(messages !== undefined && { messages }) } },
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
  // What could not be read for very long is not known any more.
  const isWithin = (at: string, milliseconds: number) => now.getTime() - new Date(at).getTime() < milliseconds;
  const readLogAt = before.readAt['kernel.log'];
  const isForgotten = !readLogAt || !isWithin(readLogAt, forgetMilliseconds);
  const kernelLog =
    section === 'kernel' ? addKernelLog(before, answer, answer.generated_at ?? now.toISOString()) : before.kernelLog;
  const audit = withMessages(answer, isForgotten && !valueOf(answer, 'kernel.log') ? null : kernelLog);
  const counters = { ...before.counters };
  const scrubs = { ...before.scrubs };
  const boot = valueOf(audit, 'kernel.boot');
  const hasRestarted = boot !== null && before.bootId !== null && boot.id !== before.bootId;

  const memory = valueOf(audit, 'kernel.memory_errors');
  // The kernel counts from zero after each start.
  count(counters, correctedMemoryCounter, { value: memory?.corrected ?? null, now, startsAgain: hasRestarted });
  const found = addParts(before, audit);
  for (const disk of valueOf(audit, 'health.disks')?.slice(0, mostParts) ?? []) {
    for (const counter of diskCounters) {
      count(counters, diskCounter(found.references.disk[disk.name] ?? disk.name, counter), {
        value: disk.health?.[counter] ?? null,
        now,
      });
    }
  }
  for (const { name, type, finished_at: finishedAt } of valueOf(audit, 'health.scrubs') ?? []) {
    if (finishedAt) scrubs[scrubReference(found.references, { name, type })] = finishedAt;
  }

  const restarts = [...before.restarts];
  if (hasRestarted && alwaysOn) {
    const at = findStart(audit, boot.started_at, now);
    if (!hasJobAt(database, machineId, at)) {
      restarts.push({ bootId: boot.id, at: at.toISOString(), wasInOrder: boot.stopped_in_order });
    }
  }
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
    ...found,
    kernelLog,
    readAt: {
      ...Object.fromEntries(Object.entries(before.readAt).filter(([, at]) => isWithin(at, forgetMilliseconds))),
      ...Object.fromEntries(
        Object.keys(audit.sections[section] ?? {})
          .map((check) => `${section}.${check}`)
          .filter(isCheckName)
          // Messages that are only remembered were not read.
          .filter((name) => valueOf(audit, name === 'kernel.messages' ? 'kernel.log' : name) !== null)
          .map((name) => [name, now.toISOString()]),
      ),
    },
  };
}

/** A machine chooses the names, and one such as `constructor` is there in every object. */
const findOwn = (values: Readonly<Record<string, string>>, name: string): string | undefined =>
  Object.hasOwn(values, name) ? values[name] : undefined;

/** A pool keeps its scrubs under another name. */
const scrubReference = (
  references: HardwareSnapshot['references'],
  { name, type }: Pick<AuditValue<'health.scrubs'>[number], 'name' | 'type'>,
) => (type === 'zfs' && findOwn(references.pool, name)) || name;
export const findScrub = (
  { scrubs, references }: Pick<HardwareSnapshot, 'scrubs' | 'references'>,
  scrub: Pick<AuditValue<'health.scrubs'>[number], 'name' | 'type'>,
) => findOwn(scrubs, scrubReference(references, scrub));

export const describeHistory = (saved: HardwareSnapshot): HardwareHistory => {
  const { counters, restarts, parts, references, readAt, kernelLog } = saved;
  const { until, behindSince, lookedAt = '', lost = [] } = kernelLog ?? {};
  return {
    increaseOf: (counter) => (counters[counter]?.changes ?? []).reduce((sum, { by }) => sum + Math.max(0, by), 0),
    wasSetBack: (counter) => (counters[counter]?.changes ?? []).some(({ by }) => by < 0),
    restarts,
    scrubbedAt: (scrub) => {
      const at = findScrub(saved, scrub);
      return at ? new Date(at) : null;
    },
    listParts: (kind, state) => parts.filter((part) => part.kind === kind && part.state === state),
    referenceOf: (kind, name) => findOwn(references[kind], name) ?? name,
    hasTwin: ({ kind, identifier }) =>
      identifier !== null && parts.filter((part) => part.kind === kind && part.identifier === identifier).length > 1,
    wasRead: (check) =>
      readAt[check] !== undefined && (check !== 'health.disks' || parts.some(({ kind }) => kind === 'disk')),
    unread: {
      lost,
      after: behindSince ? (until ?? null) : null,
      isBehindForLong: Boolean(
        until &&
        behindSince &&
        new Date(lookedAt).getTime() - new Date(behindSince).getTime() >= longBehindMilliseconds,
      ),
    },
  };
};

/** Where the next look at the messages of the kernel goes on. */
export const readKernelCursor = (database: Reader, machineId: string) =>
  readHardwareSnapshot(database, machineId).kernelLog?.cursor ?? null;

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
