import { createHash } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import {
  addressFamilyLabels,
  addressScopeLabels,
  formatDisk,
  formatMemory,
  virtualizationLabels,
  type ChangeResult,
  type Disk,
  type JsonValue,
  type SystemSection,
} from '../../shared';
import type { Database, Transaction } from '../database/connection';
import { machine, machineAddress, systemDetails } from '../database/schema';
import { recordEvent } from '../events/events';
import { findPublicOwner } from '../machines/addresses';
import { scopeAt } from '../machines/addressScope';
import { saveProxmox } from './saveProxmox';
import { saveDetectedLockdown } from '../ssh/lockdownState';
import { describeAudit, type DetectedAddress, type DetectedSpecs, type Detection } from './describeAudit';

type Machine = typeof machine.$inferSelect;
type Address = typeof machineAddress.$inferSelect;

/** Whose change it is in the events. */
const detectionActor = 'fleet';
// A new kernel keeps a few megabytes more or less for itself, which is no change of the machine.
const ignoredDifference = 0.02;
const unknownText = 'unknown';
// Machines are looked at once a day. After two missed days, another machine that shows the address has it.
const longestAbsenceMilliseconds = 2 * 86_400_000;

interface AuditOfMachine {
  machineId: string;
  /** The JSON that `fleet-audit` printed on that machine, already parsed. */
  audit: unknown;
  /** When the machine answered. */
  seenAt?: Date;
}

/**
 * Saves what `fleet-audit` found on a machine: its specs, its addresses, and which system it runs. Changes nothing that
 * the owner entered, and is safe to repeat. `problems` are for a log: parts that could not be read keep their old value.
 * `foreignAddresses` are the public ones that were not saved, because Fleet has them under another machine.
 * `areAddressesRead` says whether the IPv4 addresses that are saved now are the ones that the machine has.
 */
export function applyDetection(
  database: Database,
  { machineId, audit, seenAt = new Date() }: AuditOfMachine,
): ChangeResult<{ changes: string[]; problems: string[]; foreignAddresses: string[]; areAddressesRead: boolean }> {
  const detection = describeAudit(audit);
  if (!detection) {
    return { ok: false, problem: 'The answer of fleet-audit has a form that this version of Fleet does not know' };
  }
  return database.transaction(
    (transaction) => {
      const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!target) return { ok: false, problem: 'This machine no longer exists' };
      return { ok: true, ...saveDetection(transaction, target, detection, seenAt) };
    },
    { behavior: 'immediate' },
  );
}

/** The part of `applyDetection` for a transaction that does more. */
export function saveDetection(transaction: Transaction, target: Machine, detection: Detection, answeredAt: Date) {
  // The clock of a machine can be wrong. A moment in the future would stay the latest one until it has passed.
  const seenAt = new Date(Math.min(answeredAt.getTime(), Date.now()));
  const { system, hardware, disks, filesystems, addresses, lockdown } = detection;
  if (system) saveSection(transaction, target.id, 'system', { ...system }, seenAt);
  if (hardware) saveSection(transaction, target.id, 'hardware', { ...hardware }, seenAt);
  // The page of the central machine reads its own file instead, because its SSH port can be another one.
  if (lockdown && !target.isCentral) saveDetectedLockdown(transaction, target, lockdown, seenAt);
  if (disks) saveSection(transaction, target.id, 'disks', disks, seenAt);
  if (filesystems) saveSection(transaction, target.id, 'filesystems', filesystems, seenAt);
  const changes = saveSpecs(transaction, target, detection.specs, seenAt);
  changes.push(...saveTailnetName(transaction, target, detection.tailnetName));
  const problems = [...detection.unread];
  const foreignAddresses: string[] = [];
  if (addresses) {
    const outcome = saveAddresses(transaction, target, addresses, seenAt);
    changes.push(...outcome.changes);
    problems.push(...outcome.problems, ...outcome.foreignAddresses);
    foreignAddresses.push(...outcome.foreignAddresses);
  }
  if (detection.proxmox) {
    changes.push(...saveProxmox(transaction, target.id, detection.proxmox, seenAt));
  }
  if (changes.length > 0) {
    recordEvent(transaction, {
      machineId: target.id,
      type: 'machine_detected',
      message: changes.join('\n'),
      actor: detectionActor,
    });
  }
  return {
    changes,
    problems,
    foreignAddresses,
    areAddressesRead: addresses?.completeFamilies.includes('ipv4') ?? false,
  };
}

/** Used and free space change all the time, and are no new version. */
const leaveOutSpace = (key: string, value: unknown) => (key === 'space' ? undefined : value);

/** Adds a row only when something is different, so that the older versions stay. */
function saveSection(
  transaction: Transaction,
  machineId: string,
  section: SystemSection,
  data: Record<string, JsonValue>,
  seenAt: Date,
) {
  const hash = createHash('sha256').update(JSON.stringify(data, leaveOutSpace)).digest('hex');
  const latest = transaction
    .select()
    .from(systemDetails)
    .where(and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, section)))
    .orderBy(desc(systemDetails.lastSeenAt), desc(systemDetails.firstSeenAt))
    .limit(1)
    .get();
  if (latest?.hash === hash) {
    transaction.update(systemDetails).set({ data, lastSeenAt: seenAt }).where(eq(systemDetails.id, latest.id)).run();
    return;
  }
  transaction
    .insert(systemDetails)
    .values({ machineId, section, data, hash, firstSeenAt: seenAt, lastSeenAt: seenAt })
    // The same answer again, read by a newer version of Fleet that takes more from it.
    .onConflictDoUpdate({
      target: [systemDetails.machineId, systemDetails.section, systemDetails.firstSeenAt],
      set: { data, hash, lastSeenAt: seenAt },
    })
    .run();
}

const isAboutEqual = (before: number | null, after: number | null) =>
  before === after ||
  (before !== null && after !== null && Math.abs(after - before) <= Math.max(before, after) * ignoredDifference);

function listSpecChanges(before: Machine, found: DetectedSpecs): string[] {
  const after = { ...before, ...found };
  const texts = (specs: Machine): [label: string, text: string][] => [
    ['System', specs.os ?? unknownText],
    ['Architecture', specs.arch ?? unknownText],
    ['Virtualization', specs.virtualization ? virtualizationLabels[specs.virtualization] : unknownText],
    ['CPU threads', specs.threads === null ? unknownText : String(specs.threads)],
    ['CPU', specs.cpuModel ?? unknownText],
    ['CPU speed', specs.cpuGhz === null ? unknownText : `${specs.cpuGhz} GHz`],
  ];
  const old = new Map(texts(before));
  const lines = texts(after).flatMap(([label, text]) =>
    old.get(label) === text ? [] : [`${label}: ${old.get(label) ?? unknownText} → ${text}`],
  );
  if (before.ramMb !== after.ramMb) {
    const format = (value: number | null) => (value === null ? unknownText : formatMemory(value));
    lines.push(`RAM: ${format(before.ramMb)} → ${format(after.ramMb)}`);
  }
  lines.push(...listDiskChanges(before.disks, after.disks));
  if (before.diskTotalGb !== after.diskTotalGb) {
    const format = (value: number | null) => (value === null ? unknownText : `${value} GB`);
    lines.push(`Disk space: ${format(before.diskTotalGb)} → ${format(after.diskTotalGb)}`);
  }
  return lines;
}

/** One line for each disk that is new, gone, or different. */
function listDiskChanges(before: Disk[] | null, after: Disk[] | null): string[] {
  // Disks that Fleet sees for the first time are no change of the machine.
  if (before === null || after === null) return [];
  const remaining = new Set(before);
  const previousOf = new Map<Disk, Disk>();
  const match = (isSame: (old: Disk, disk: Disk) => boolean) => {
    for (const disk of after) {
      if (previousOf.has(disk)) continue;
      const previous = [...remaining].filter((old) => isSame(old, disk));
      const [found] = previous.length > 1 ? previous.filter(({ device }) => device === disk.device) : previous;
      if (!found) continue;
      previousOf.set(disk, found);
      remaining.delete(found);
    }
  };
  // Names such as sda can change places at a restart, so the serial number decides where there is one.
  match((old, disk) => Boolean(old.serial) && old.serial === disk.serial);
  match((old, disk) => old.device === disk.device && !(old.serial && disk.serial));

  const size = ({ sizeGb }: Disk) => (sizeGb === null ? unknownText : `${sizeGb} GB`);
  const membership = ({ raidMembership }: Disk) => (raidMembership ? `part of ${raidMembership}` : 'on its own');
  return [
    ...[...remaining].map((disk) => `Disk removed: ${formatDisk(disk)}`),
    ...after.flatMap((disk) => {
      const old = previousOf.get(disk);
      if (!old) return [`New disk: ${formatDisk(disk)}`];
      return [
        ...(size(old) === size(disk) ? [] : [`Disk ${disk.device}: ${size(old)} → ${size(disk)}`]),
        ...(membership(old) === membership(disk)
          ? []
          : [`Disk ${disk.device}: ${membership(old)} → ${membership(disk)}`]),
      ];
    }),
  ];
}

function saveSpecs(transaction: Transaction, target: Machine, detected: DetectedSpecs, seenAt: Date): string[] {
  if (Object.keys(detected).length === 0) return [];
  const found = { ...detected };
  // The old value stays, so that many small steps are noticed once they add up.
  for (const column of ['ramMb', 'diskTotalGb'] as const) {
    if (isAboutEqual(target[column], found[column] ?? null)) delete found[column];
  }
  transaction
    .update(machine)
    .set({
      ...found,
      specsSource: 'detected',
      specsDetectedAt: seenAt,
      // Unchanged, because a form that the owner has open would otherwise be refused. See `seenUpdatedAt`.
      updatedAt: target.updatedAt,
    })
    .where(eq(machine.id, target.id))
    .run();
  return target.specsSource === 'none' ? [] : listSpecChanges(target, found);
}

/** The name that the machine really has on the tailnet, which can differ from its name in Fleet. */
function saveTailnetName(transaction: Transaction, target: Machine, tailnetName: string | null): string[] {
  const { id, tailnetName: before, updatedAt } = target;
  if (tailnetName === null || tailnetName === before) return [];
  transaction.update(machine).set({ tailnetName, updatedAt }).where(eq(machine.id, id)).run();
  // Without a dot it was only the short name that Fleet assumed.
  return before?.includes('.') ? [`Name on the tailnet: ${before} → ${tailnetName}`] : [];
}

function saveAddresses(
  transaction: Transaction,
  { id: machineId, name, hosting }: Machine,
  { found, completeFamilies, isProviderDataUnread }: NonNullable<Detection['addresses']>,
  seenAt: Date,
) {
  const listRows = (id = machineId) =>
    transaction.select().from(machineAddress).where(eq(machineAddress.machineId, id)).all();
  const change = (id: string, values: Partial<Address>) =>
    transaction.update(machineAddress).set(values).where(eq(machineAddress.id, id)).run();

  const before = listRows();
  const wasDetected = before.some(({ lastSeenAt }) => lastSeenAt !== null);
  const known = new Map(before.map((row) => [row.address, row]));
  const changes: string[] = [];
  const problems: string[] = [];
  const foreignAddresses: string[] = [];

  for (const { isOutgoing: _, scope: reportedScope, ...address } of found) {
    const row = known.get(address.address);
    const scope = scopeAt(reportedScope, hosting);
    const owner = scope === 'public' ? findPublicOwner(transaction, address.address) : undefined;
    if (owner && owner.machineId !== machineId && hasLost(owner, seenAt)) {
      change(owner.addressId, { status: 'missing' });
      const lines = [
        `${address.address} is on ${name ?? 'a machine without a name'} now`,
        ...choosePrimaryAddresses(listRows(owner.machineId), [], change),
      ];
      recordEvent(transaction, {
        machineId: owner.machineId,
        type: 'machine_detected',
        message: lines.join('\n'),
        actor: detectionActor,
      });
    } else if (owner && owner.machineId !== machineId) {
      foreignAddresses.push(
        `${address.address} is on this machine, but belongs to ${owner.name ?? 'a machine without a name'}`,
      );
      continue;
    }
    // It would come back after the owner removed it, so from now on it counts as detected. The label stays.
    const seen = {
      ...address,
      scope,
      evidence: scope === 'private' ? (isProviderDataUnread && keepProviderEvidence(row)) || address.evidence : null,
      source: 'detected',
      status: 'active',
      lastSeenAt: seenAt,
    } as const;
    if (!row) {
      transaction
        .insert(machineAddress)
        .values({ ...seen, machineId, firstSeenAt: seenAt })
        .run();
      changes.push(`New address on the machine: ${address.address}`);
      continue;
    }
    change(row.id, { ...seen, isPrimary: row.isPrimary && row.scope === scope });
    if (row.status === 'missing') changes.push(`${address.address} is on the machine again`);
  }

  const present = new Set(found.map(({ address }) => address));
  for (const { id, address, family, status, lastSeenAt } of before) {
    // One that was never seen here cannot be seen from inside, such as one that the provider translates.
    if (status === 'missing' || lastSeenAt === null || present.has(address)) continue;
    if (!completeFamilies.includes(family)) continue;
    change(id, { status: 'missing' });
    changes.push(`${address} is no longer on the machine`);
  }

  changes.push(...choosePrimaryAddresses(listRows(), found, change));
  return { changes: wasDetected ? changes : [], problems, foreignAddresses };
}

/** Whether the machine was not seen with the address for so long that another one can have it. A typed address stays. */
const hasLost = ({ lastSeenAt }: Pick<Address, 'lastSeenAt'>, now: Date) =>
  lastSeenAt !== null && now.getTime() - lastSeenAt.getTime() > longestAbsenceMilliseconds;

const keepProviderEvidence = (row: Address | undefined) =>
  row?.evidence === 'cloud_init_anchor' || row?.evidence === 'cloud_init_private' ? row.evidence : null;

/** Gives each family and scope a primary address when it has none that is active. The owner's choice stays. */
function choosePrimaryAddresses(
  rows: Address[],
  found: DetectedAddress[],
  change: (id: string, values: Partial<Address>) => void,
): string[] {
  const outgoing = new Set(found.filter(({ isOutgoing }) => isOutgoing).map(({ address }) => address));
  const isProviderInternal = ({ evidence }: Address) =>
    evidence === 'cloud_init_anchor' || evidence === 'shared_interface';
  const groups = new Map<string, Address[]>();
  for (const row of rows) {
    const name = `${addressScopeLabels[row.scope]} ${addressFamilyLabels[row.family]}`;
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  return [...groups].flatMap(([name, group]) => {
    const active = group.filter(({ status }) => status === 'active');
    if (active.some(({ isPrimary }) => isPrimary)) return [];
    const [next] = active.sort(
      (first, second) =>
        Number(outgoing.has(second.address)) - Number(outgoing.has(first.address)) ||
        Number(isProviderInternal(first)) - Number(isProviderInternal(second)) ||
        first.firstSeenAt.getTime() - second.firstSeenAt.getTime(),
    );
    if (!next) return [];
    // One after the other, because the database allows only one primary address at any moment.
    const previous = group.find(({ isPrimary }) => isPrimary);
    if (previous) change(previous.id, { isPrimary: false });
    change(next.id, { isPrimary: true });
    return previous ? [`Primary ${name} address: ${previous.address} → ${next.address}`] : [];
  });
}
