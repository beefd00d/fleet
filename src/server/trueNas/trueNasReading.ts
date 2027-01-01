import { and, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import {
  checkDefinitions,
  isCheckKey,
  outsideCheckKeys,
  readPulseTrueNas,
  trueNasCheckKeys,
  trueNasSnapshotSchema,
  type TrueNasData,
  type TrueNasSource,
} from '../../shared';
import { endChecks } from '../checks/endChecks';
import { saveResults } from '../checks/saveResults';
import { readSubject, type CheckSettings } from '../checks/subject';
import type { Reader, Transaction } from '../database/connection';
import { checkResult, machine, service, snapshot } from '../database/schema';
import { readPollState } from '../integrations/integrationHealth';
import { listTrueNasMachines, readTrueNasSnapshot } from './trueNasSnapshot';

const keysOfTrueNas: readonly string[] = [...trueNasCheckKeys, ...outsideCheckKeys];
const keysOfOthers = Object.keys(checkDefinitions)
  .filter(isCheckKey)
  .filter((key) => !keysOfTrueNas.includes(key));
const bytesPerMegabyte = 1024 ** 2;

export interface TrueNasReading {
  source: TrueNasSource;
  data: TrueNasData;
  readAt: Date;
  /** Whether it still says how the system is now. */
  isCurrent: boolean;
}

type SnapshotRow = Pick<typeof snapshot.$inferSelect, 'integration' | 'payload' | 'fetchedAt'>;

/**
 * What is known about a TrueNAS system. A key that the owner entered in Fleet gives more than Pulse does, so its answer wins while it works.
 * `isCurrent` says whether an answer of that age still counts.
 */
export function chooseTrueNasReading(
  rows: SnapshotRow[],
  isCurrent: (source: TrueNasSource, readAt: Date) => boolean,
): TrueNasReading | null {
  const rowOf = (source: TrueNasSource) => rows.find(({ integration }) => integration === source);
  const ownRow = rowOf('truenas');
  const own = trueNasSnapshotSchema.safeParse(ownRow?.payload).data;
  const ofPulse = readPulseTrueNas(rowOf('pulse')?.payload);
  const readings: (TrueNasReading & { isWorking: boolean })[] = [];
  const add = (source: TrueNasSource, data: TrueNasData, readAt: Date, hasProblem: boolean) => {
    const isNew = isCurrent(source, readAt);
    readings.push({ source, data, readAt, isCurrent: isNew, isWorking: isNew && !hasProblem });
  };
  if (ownRow && own?.data) add('truenas', own.data, ownRow.fetchedAt, own.problem !== null);
  if (ofPulse) add('pulse', ofPulse.data, new Date(ofPulse.readAt), false);
  const newest = readings.toSorted((first, second) => second.readAt.getTime() - first.readAt.getTime())[0];
  const chosen = readings.find(({ isWorking }) => isWorking) ?? newest;
  if (!chosen) return null;
  const { isWorking: _, ...reading } = chosen;
  return reading;
}

export function readTrueNasReading(database: Reader, machineId: string, now = new Date()): TrueNasReading | null {
  const rows = database
    .select()
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), inArray(snapshot.integration, ['pulse', 'truenas'])))
    .all();
  return chooseTrueNasReading(rows, (source, readAt) => {
    const { oldestAcceptable } = readPollState(database, source);
    return oldestAcceptable !== null && now.getTime() - readAt.getTime() <= oldestAcceptable;
  });
}

/** Fleet has never looked at the machine itself, so this is all that is known about it. */
function fillSpecs(transaction: Transaction, target: typeof machine.$inferSelect, data: TrueNasData) {
  const { version, cpuModel, threads, memoryTotalBytes } = data;
  const found = {
    os: version.startsWith('TrueNAS') ? version : `TrueNAS ${version}`,
    cpuModel: cpuModel ?? target.cpuModel,
    threads: threads ?? target.threads,
    ramMb: memoryTotalBytes === null ? target.ramMb : Math.round(memoryTotalBytes / bytesPerMegabyte),
  };
  transaction
    .update(machine)
    // `updatedAt` stays, because a form that the owner has open would otherwise be refused.
    .set({ ...found, updatedAt: target.updatedAt })
    .where(and(eq(machine.id, target.id), isNull(machine.specsDetectedAt)))
    .run();
}

export const isTrueNasApp = (machineId: string) => and(eq(service.machineId, machineId), eq(service.source, 'truenas'));

/** The apps of a TrueNAS system among the services of all machines. */
function saveApps(transaction: Transaction, machineId: string, apps: TrueNasData['apps'], seenAt: Date) {
  if (!apps) return;
  const names = apps.map(({ name }) => name);
  transaction
    .delete(service)
    .where(and(isTrueNasApp(machineId), notInArray(service.externalId, names)))
    .run();
  for (const { name, state } of apps) {
    const values = { name, runningState: state, lastSeenAt: seenAt };
    transaction
      .insert(service)
      // TrueNAS allows a name only once.
      .values({ machineId, source: 'truenas', externalId: name, type: 'application', ...values })
      .onConflictDoUpdate({ target: [service.machineId, service.source, service.externalId], set: values })
      .run();
  }
}

/** After a new answer of `source`: saves what other pages need from it, and judges the checks. The answer that counts can be the other one. */
export function applyTrueNasAnswer(
  transaction: Transaction,
  settings: CheckSettings,
  { machineId, source, now }: { machineId: string; source: TrueNasSource; now: Date },
) {
  const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
  const reading = readTrueNasReading(transaction, machineId, now);
  const own = readTrueNasSnapshot(transaction, machineId);
  if (!target) return;
  // Those of a machine that got this main role later.
  endChecks(transaction, machineId, keysOfOthers);
  if (!reading && !own) {
    // Nobody reads it, such as after its item in Pulse was unlinked. What was found then says nothing any more.
    endChecks(transaction, machineId, trueNasCheckKeys);
    transaction.delete(service).where(isTrueNasApp(machineId)).run();
    return;
  }
  // The task that reads the other one judges it.
  if (reading?.isCurrent && reading.source !== source && !own?.problem) return;
  if (reading?.isCurrent && reading.source === source) {
    fillSpecs(transaction, target, reading.data);
    saveApps(transaction, machineId, reading.data.apps, reading.readAt);
  }
  const isUsable = reading?.isCurrent && !(reading.source === 'truenas' && own?.problem);
  const subject = readSubject(transaction, settings, {
    machine: target,
    audit: { problem: 'Fleet never logs in to a TrueNAS system' },
    outside: { answers: [], problems: [], notChecked: [] },
    trueNas: {
      data: isUsable ? reading.data : null,
      problem: isUsable ? null : (own?.problem?.text ?? 'Pulse has no new answer of this TrueNAS system'),
      own,
    },
    now,
  });
  saveResults(transaction, subject, { keys: trueNasCheckKeys });
}

/** What was saved about TrueNAS systems that are none any more, or no longer in use. */
function forgetFormerTrueNas(transaction: Transaction) {
  const current = listTrueNasMachines(transaction).map(({ id }) => id);
  transaction
    .delete(service)
    .where(and(eq(service.source, 'truenas'), notInArray(service.machineId, current)))
    .run();
  const former = transaction
    .selectDistinct({ machineId: checkResult.machineId })
    .from(checkResult)
    .where(and(inArray(checkResult.checkKey, trueNasCheckKeys), notInArray(checkResult.machineId, current)))
    .all();
  for (const { machineId } of former) endChecks(transaction, machineId, trueNasCheckKeys);
}

/** After each reading of Pulse, whether it worked or not. */
export function judgeTrueNasOfPulse(transaction: Transaction, settings: CheckSettings, now: Date) {
  for (const { id: machineId } of listTrueNasMachines(transaction)) {
    applyTrueNasAnswer(transaction, settings, { machineId, source: 'pulse', now });
  }
  forgetFormerTrueNas(transaction);
}
