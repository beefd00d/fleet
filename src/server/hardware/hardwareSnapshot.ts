import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import { readAuditCheck, type Audit, type AuditCheckName, type AuditValue, type JsonValue } from '../../shared';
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
  /** By how much it grew, and when that was seen. */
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
  isMissing: z.boolean(),
});
export type Part = z.infer<typeof partSchema>;
/** A machine that was taken over must not fill the database. */
const mostParts = 300;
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
  /** Every disk, array and pool that was seen, because one that fails completely is not in the answer at all. */
  parts: z.array(partSchema).default([]),
});
export type HardwareSnapshot = z.infer<typeof snapshotSchema>;
export type Restart = z.infer<typeof restartSchema>;

/** What the checks need to know from before. */
export interface HardwareHistory {
  /** By how much a counter grew in the last 7 days. */
  increaseOf: (counter: string) => number;
  restarts: readonly Restart[];
  scrubbedAt: (name: string) => Date | null;
  listMissing: (kind: PartKind) => Part[];
}

const nothingYet: HardwareSnapshot = {
  kernel: null,
  health: null,
  counters: {},
  bootId: null,
  restarts: [],
  scrubs: {},
  parts: [],
};

type Disk = AuditValue<'health.disks'>[number];
type NamedDisk = Pick<Disk, 'serial' | 'name'>;
/**
 * What was counted before belongs to the same disk, also when its name changed at a start. Some makers give all their disks the same serial
 * number, and then the name has to tell them apart.
 */
export const referenceOf = ({ serial, name }: NamedDisk, all: readonly NamedDisk[]) => {
  if (!serial) return name;
  return all.filter((disk) => disk.serial === serial).length > 1 ? `${serial} ${name}` : serial;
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
  // The first value says nothing about when it grew. A smaller one is of a counter that somebody set back.
  const by = from === undefined || !before ? 0 : Math.max(0, value - from);
  counters[name] = { value, seenAt: at, changes: [...(before?.changes ?? []), ...(by > 0 ? [{ at, by }] : [])] };
}

/** Compares what is there now with what was seen before. `isSame` finds a thing that has only another reference now. */
function updateParts(
  before: readonly Part[],
  kind: PartKind,
  present: readonly Omit<Part, 'kind' | 'isMissing'>[],
  isSame: (part: Part) => 'hidden' | 'renamed' | false = () => false,
): Part[] {
  const absent = before
    .filter((part) => part.kind === kind && !present.some(({ reference }) => reference === part.reference))
    .flatMap((part) => {
      const sameness = isSame(part);
      return sameness === 'renamed' ? [] : [{ ...part, isMissing: !sameness }];
    });
  const now = present.map((part) => ({ ...part, kind, isMissing: false }));
  return [...before.filter((part) => part.kind !== kind), ...now, ...absent].slice(0, mostParts);
}

/** Only a whole answer tells that something is gone. */
function findParts(before: readonly Part[], audit: Audit): Part[] {
  let parts = [...before];
  const disks = readAuditCheck(audit, 'health.disks');
  if (disks.status === 'known') {
    const all = disks.value;
    const present = all
      .filter(({ state }) => state === 'read')
      .map((disk) => ({
        reference: referenceOf(disk, all),
        name: disk.name,
        detail: disk.model,
        serial: disk.serial,
        wasFailing:
          disk.health?.passed === false ||
          Boolean(disk.health?.failing.length) ||
          disk.health?.self_test.last?.result === 'failed',
      }));
    // A disk that does not answer can have another serial number, because then lsblk says it.
    parts = updateParts(parts, 'disk', present, ({ name }) =>
      all.some((disk) => disk.name === name && disk.state !== 'read') ? 'hidden' : false,
    );
  }
  const arrays = readAuditCheck(audit, 'health.arrays');
  if (arrays.status === 'known') {
    const present = arrays.value.map(({ name, level }) => ({
      reference: name,
      name,
      detail: level,
      serial: null,
      wasFailing: true,
    }));
    // Linux can give an array another number at a start.
    const added = present.filter(
      ({ name }) => !before.some((part) => part.kind === 'array' && part.reference === name),
    );
    parts = updateParts(parts, 'array', present, ({ detail }) =>
      added.some((array) => array.detail === detail) ? 'renamed' : false,
    );
  }
  const filesystems = readAuditCheck(audit, 'kernel.filesystem_errors');
  if (filesystems.status === 'known') {
    const pools = filesystems.value.filter(({ type }) => type === 'zfs');
    parts = updateParts(
      parts,
      'pool',
      pools.map(({ name }) => ({ reference: name, name, detail: null, serial: null, wasFailing: true })),
    );
  }
  return parts;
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

/** Adds a new answer to what is known from before. */
function addSection(
  database: Reader,
  { id: machineId, alwaysOn }: Pick<typeof machine.$inferSelect, 'id' | 'alwaysOn'>,
  section: HardwareSection,
  { audit, now }: { audit: Audit; now: Date },
): HardwareSnapshot {
  const before = readHardwareSnapshot(database, machineId);
  const counters = { ...before.counters };
  const scrubs = { ...before.scrubs };
  const boot = valueOf(audit, 'kernel.boot');
  const hasRestarted = boot !== null && before.bootId !== null && boot.id !== before.bootId;

  const memory = valueOf(audit, 'kernel.memory_errors');
  // The kernel counts from zero after each start.
  count(counters, correctedMemoryCounter, { value: memory?.corrected ?? null, now, startsAgain: hasRestarted });
  const disks = valueOf(audit, 'health.disks') ?? [];
  for (const disk of disks) {
    for (const counter of diskCounters) {
      count(counters, diskCounter(referenceOf(disk, disks), counter), { value: disk.health?.[counter] ?? null, now });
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
    parts: findParts(before.parts, audit),
  };
}

export const describeHistory = ({ counters, restarts, scrubs, parts }: HardwareSnapshot): HardwareHistory => ({
  increaseOf: (counter) => (counters[counter]?.changes ?? []).reduce((sum, { by }) => sum + by, 0),
  restarts,
  scrubbedAt: (name) => (scrubs[name] ? new Date(scrubs[name]) : null),
  listMissing: (kind) => parts.filter((part) => part.kind === kind && part.isMissing),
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

/** Saves a new answer, and gives what the checks need to judge it. */
export function saveHardware(
  transaction: Transaction,
  target: Pick<typeof machine.$inferSelect, 'id' | 'alwaysOn'>,
  section: HardwareSection,
  answer: { audit: Audit; now: Date },
): HardwareHistory {
  const saved = addSection(transaction, target, section, answer);
  // Every field is JSON already.
  const values = { payload: saved as unknown as JsonValue, fetchedAt: answer.now };
  transaction
    .insert(snapshot)
    .values({ machineId: target.id, integration: hardwareKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
  if (section === 'health') saveDisks(transaction, target.id, answer.audit, answer.now);
  return describeHistory(saved);
}
