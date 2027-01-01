import { and, desc, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
  formatBytes,
  readAuditCheck,
  type Audit,
  type ChangeResult,
  type CheckKey,
  type MachineTaskKey,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { diskHealth, machine, scheduleRun, taskRequest } from '../database/schema';
import { newAuditAdvice } from '../firewall/findRuleProblem';
import { formatMoment } from '../formatMoment';
import { makeId } from '../checks/observation';
import { readMachineChecks } from '../checks/readChecks';
import { describeWork } from '../checks/judges/hardware';
import { listCheckedMachines } from '../machines/checkedMachines';
import { requestTask } from '../schedules/schedules';
import { listPublicAddresses } from '../ssh/lockdownState';
import {
  auditOf,
  findScrub,
  readHardwareSnapshot,
  valueOf,
  type HardwareSnapshot,
  type Part,
} from './hardwareSnapshot';
import { describeTestCommand, listTestableDisks, type HealthDisk } from './selfTests';

const hardwareTasks = ['kernel_check', 'hardware_check'] as const satisfies MachineTaskKey[];
const historyDays = 30;
const dayMilliseconds = 24 * 60 * 60 * 1000;
/** What `systemd-detect-virt` says on a physical machine. */
const noVirtualization = 'none';
/** What the provider can do something about. An error of a filesystem or too little memory is the owner's. */
const matterOfProvider: readonly CheckKey[] = [
  'hardware_disks',
  'hardware_disk_tests',
  'hardware_raid',
  'hardware_disk_errors',
  'hardware_memory',
  'hardware_temperature',
];
const messagesForProvider = ['disk_error', 'disk_reset', 'hardware_uncorrected', 'hardware_corrected', 'overheating'];
const filesystemsWithoutProof = ['ext2', 'ext3', 'ext4', 'xfs'];

export interface Reading {
  label: string;
  value: string;
}

const diskKinds = { hdd: 'Hard disk', ssd: 'SSD', nvme: 'NVMe SSD' } as const;
const testResults = { passed: 'passed', failed: 'failed', stopped: 'stopped before its end' } as const;
const silentStates: Readonly<Record<Exclude<HealthDisk['state'], 'read'>, string>> = {
  asleep: 'It slept, and Fleet did not wake it',
  off: 'SMART is switched off on this disk, so it says nothing about its health',
  unsupported: 'It says nothing about its health',
  unreadable: 'It gave no answer',
};

const reading = (label: string, value: number | null | undefined, sign = ''): Reading[] =>
  value === null || value === undefined ? [] : [{ label, value: `${value.toLocaleString('en-US')}${sign}` }];

const describeCounts = (disk: {
  reallocated: number | null;
  pending: number | null;
  mediaErrors: number | null;
  wear: number | null;
}): Reading[] => [
  ...reading('Replaced sectors', disk.reallocated),
  ...reading('Unreadable sectors', disk.pending),
  ...reading('Read and write errors', disk.mediaErrors),
  ...reading('Worn', disk.wear, '%'),
];

function describeSelfTest({ health }: HealthDisk): string | null {
  if (!health) return null;
  const { can_test: canTest, is_running: isRunning, remaining_percent: remaining, last } = health.self_test;
  if (!canTest) return 'This disk cannot test itself';
  const now = isRunning ? `A test runs now${remaining === null ? '' : `, ${remaining}% left`}. ` : '';
  if (!last) return `${now}No finished self-test yet`;
  const hours =
    last.power_on_hours === null ? '' : ` after ${last.power_on_hours.toLocaleString('en-US')} hours of running`;
  return `${now}Self-test (${last.kind}) ${testResults[last.result]}${hours}`;
}

function listDiskHistory(database: Reader, machineId: string, now: Date) {
  return database
    .select()
    .from(diskHealth)
    .where(
      and(
        eq(diskHealth.machineId, machineId),
        gte(diskHealth.checkedAt, new Date(now.getTime() - historyDays * dayMilliseconds)),
      ),
    )
    .orderBy(desc(diskHealth.checkedOn))
    .all();
}

function describeDisk(disk: HealthDisk, history: ReturnType<typeof listDiskHistory>, isSerialShared: boolean) {
  const { name, kind, model, serial, size_bytes: size, state, problem, health } = disk;
  return {
    name,
    kind: kind && diskKinds[kind],
    size: size === null ? null : formatBytes(size),
    model,
    serial,
    note: state === 'read' ? null : `${silentStates[state]}${problem ? `: ${problem}` : ''}`,
    isHealthy: health ? health.passed !== false && health.failing.length === 0 : null,
    readings: health
      ? [
          ...describeCounts({
            reallocated: health.reallocated,
            pending: health.pending,
            mediaErrors: health.media_errors,
            wear: health.wear_percent,
          }),
          ...reading('Temperature', health.temperature, ' °C'),
          ...reading('Hours of running', health.power_on_hours),
          ...reading('Entries in its error log', health.error_log_count),
        ]
      : [],
    selfTest: describeSelfTest(disk),
    history: history
      .filter((row) => row.serial === (serial ?? '') && (row.device === name || (serial !== null && !isSerialShared)))
      .map((row) => ({
        day: row.checkedOn,
        readings: describeCounts({
          reallocated: row.reallocated,
          pending: row.pendingSectors,
          mediaErrors: row.mediaErrors,
          wear: row.wearPercent,
        }),
      })),
  };
}

const describeMissingDisk = ({ name, detail, identifier }: Part): ReturnType<typeof describeDisk> => ({
  name,
  kind: null,
  size: null,
  model: detail,
  serial: identifier,
  note: 'It is gone. Fleet saw it before',
  isHealthy: null,
  readings: [],
  selfTest: null,
  history: [],
});

/** Why the machine cannot see the hardware below it, or null when it can. A virtual machine can have a disk of its own, so the disks decide. */
function describeOwner(
  { hosting, virtualization }: typeof machine.$inferSelect,
  health: Audit,
  knowsDisks: boolean,
): { title: string; text: string } | null {
  // Without an answer nobody knows that there is nothing to see.
  const answer = readAuditCheck(health, 'health.disks').status;
  if (knowsDisks || answer === 'missing' || answer === 'unknown') return null;
  const found = valueOf(health, 'health.virtualization');
  const isVirtual = found
    ? found.type !== noVirtualization
    : virtualization !== null && virtualization !== 'bare_metal';
  const disks = valueOf(health, 'health.disks') ?? [];
  if (!isVirtual || disks.some(({ state }) => state !== 'unsupported')) return null;
  return {
    title:
      hosting === 'home'
        ? 'Hardware is managed by the machine that this one runs on'
        : 'Hardware is managed by the provider',
    text:
      'This is a virtual machine or a container. It cannot see the real disks, memory and sensors, so Fleet watches only for the signs of ' +
      'a fault: errors of its disks and filesystems, disks that become read-only, and restarts.',
  };
}

function describeUnseenDisks(health: Audit): string[] {
  const disks = readAuditCheck(health, 'health.disks');
  if (valueOf(health, 'health.virtualization')?.is_container) return [];
  if (disks.status === 'absent') {
    return [
      'The health of the disks. The program for it is not installed. Install it on the machine: sudo apt install smartmontools',
    ];
  }
  const all = valueOf(health, 'health.disks');
  return all && all.length > 0 && all.every(({ state }) => state === 'unsupported')
    ? ['The health of the disks. They say nothing about it, for example because a RAID controller hides them.']
    : [];
}

function listUnseen({ kernel, health }: { kernel: Audit; health: Audit }, isVirtual: boolean): string[] {
  const isMemoryUnseen = !isVirtual && readAuditCheck(kernel, 'kernel.memory_errors').status === 'absent';
  const mounts = valueOf(kernel, 'kernel.mounts') ?? [];
  return [
    ...(isVirtual && readAuditCheck(health, 'health.disks').status !== 'absent' ? [] : describeUnseenDisks(health)),
    ...(isMemoryUnseen
      ? ['Errors of the memory. This machine has no memory that reports them (ECC), or its system cannot read them.']
      : []),
    ...(mounts.some(({ type }) => filesystemsWithoutProof.includes(type))
      ? [
          'Quietly damaged files. ext4 and XFS do not verify what is in a file, so only ZFS, Btrfs or a check of a backup finds them.',
        ]
      : []),
  ];
}

/** Ready to copy. Fleet sends it to nobody. It has the serial numbers on purpose, so that the provider finds the right disk. */
function writeProviderMessage(
  database: Reader,
  target: typeof machine.$inferSelect,
  { findings, kernel, disks, missing }: { findings: string[]; kernel: Audit; disks: HealthDisk[]; missing: Part[] },
): string | null {
  if (target.hosting !== 'provider' || findings.length === 0) return null;
  const addresses = listPublicAddresses(database, target).map(({ address }) => address);
  const messages = (valueOf(kernel, 'kernel.messages') ?? []).filter(({ kind }) => messagesForProvider.includes(kind));
  const list = (title: string, lines: string[]) =>
    lines.length > 0 ? ['', `${title}:`, ...lines.map((line) => `- ${line}`)] : [];
  return [
    'Hello,',
    '',
    `my server ${[target.providerLabel, ...addresses].filter(Boolean).join(', ') || target.name || ''} shows signs of failing hardware.`,
    ...list('What was found', findings),
    ...list('Disks', [
      ...missing.map(
        ({ name, detail, identifier }) =>
          `${name}, which is gone: ${detail ?? 'unknown model'}, serial number ${identifier ?? 'unknown'}`,
      ),
      ...disks
        .filter(({ state }) => state !== 'unsupported')
        .map(({ name, model, serial, health }) =>
          [
            `${name}: ${model ?? 'unknown model'}, serial number ${serial ?? 'unknown'}`,
            ...(health
              ? describeCounts({
                  reallocated: health.reallocated,
                  pending: health.pending,
                  mediaErrors: health.media_errors,
                  wear: health.wear_percent,
                }).map(({ label, value }) => `${label.toLowerCase()}: ${value}`)
              : []),
          ].join(', '),
        ),
    ]),
    ...list(
      'Messages of the system in the last 7 days',
      messages.map(
        ({ count, last_at: lastAt, last_message: text }) =>
          `${count === 1 ? 'once' : `${count} times, last`} at ${lastAt}: ${text}`,
      ),
    ),
    '',
    'Please check the hardware. Before you replace something or switch the server off, tell me when, so that I can look at my backup first.',
    '',
    'Thank you',
  ].join('\n');
}

const isReading = (database: Reader, machineId: string) => {
  const matches = (table: typeof taskRequest | typeof scheduleRun) =>
    and(eq(table.machineId, machineId), inArray(table.taskKey, [...hardwareTasks]));
  return Boolean(
    database.select({ id: taskRequest.id }).from(taskRequest).where(matches(taskRequest)).get() ??
    database
      .select({ id: scheduleRun.id })
      .from(scheduleRun)
      .where(and(matches(scheduleRun), isNull(scheduleRun.finishedAt)))
      .get(),
  );
};

/** Why a last look gave nothing, or null when both did. */
function findSkipReason(database: Reader, machineId: string): string | null {
  for (const taskKey of hardwareTasks) {
    const last = database
      .select({ result: scheduleRun.result, skipReason: scheduleRun.skipReason })
      .from(scheduleRun)
      .where(
        and(eq(scheduleRun.machineId, machineId), eq(scheduleRun.taskKey, taskKey), isNotNull(scheduleRun.finishedAt)),
      )
      .orderBy(desc(scheduleRun.finishedAt))
      .get();
    if (last?.result === 'skipped' && last.skipReason) return last.skipReason;
  }
  return null;
}

const auditOfSection = (snapshot: HardwareSnapshot, section: 'kernel' | 'health') =>
  auditOf(section, snapshot[section]?.checks ?? {});

/** For the tab **Hardware** of a machine. */
export function describeHardware(database: Reader, machineId: string, now = new Date()) {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return null;
  const saved = readHardwareSnapshot(database, machineId);
  const kernel = auditOfSection(saved, 'kernel');
  const health = auditOfSection(saved, 'health');
  const disks = valueOf(health, 'health.disks') ?? [];
  const owner = describeOwner(
    target,
    health,
    saved.parts.some(({ kind }) => kind === 'disk'),
  );
  const history = listDiskHistory(database, machineId, now);
  const checks = readMachineChecks(database, machineId, now).checks.filter(({ area }) => area === 'hardware');
  const memory = valueOf(kernel, 'kernel.memory_errors');
  const openIds = checks.flatMap(({ differences }) => differences.map(({ id }) => id));
  const missing = saved.parts.filter(
    ({ kind, reference, state }) =>
      kind === 'disk' && state === 'missing' && openIds.includes(makeId('disk', reference, 'gone')),
  );
  return {
    isReading: isReading(database, machineId),
    canRead: listCheckedMachines(database).some(({ id }) => id === machineId),
    kernelReadAt: saved.kernel && formatMoment(new Date(saved.kernel.seenAt)),
    healthReadAt: saved.health && formatMoment(new Date(saved.health.seenAt)),
    skipReason: findSkipReason(database, machineId),
    owner,
    unseen: saved.kernel ? listUnseen({ kernel, health }, owner !== null) : [],
    checks: checks.filter(({ differences, state }) => differences.length > 0 || state !== 'ok'),
    providerMessage: writeProviderMessage(database, target, {
      kernel,
      disks,
      missing,
      findings: checks
        .filter(({ key }) => matterOfProvider.includes(key))
        .flatMap(({ differences }) => differences.flatMap(({ actual }) => (actual ? [actual] : []))),
    }),
    disks: [
      ...missing.map(describeMissingDisk),
      ...disks.map((disk) =>
        describeDisk(
          disk,
          history,
          disk.serial !== null &&
            saved.parts.filter(({ kind, identifier }) => kind === 'disk' && identifier === disk.serial).length > 1,
        ),
      ),
    ],
    arrays: (valueOf(health, 'health.arrays') ?? []).map((array) => ({
      name: array.name,
      level: array.level,
      text: [
        array.expected_members === null
          ? null
          : `${array.working_members ?? 0} of ${array.expected_members} disks work`,
        array.is_running ? null : 'It did not start',
        array.work && `It is ${describeWork(array.work, array.work_percent)}`,
      ]
        .filter(Boolean)
        .join('. '),
    })),
    filesystems: (valueOf(kernel, 'kernel.filesystem_errors') ?? []).map(({ name, type, errors, state }) => ({
      name,
      type,
      text: `${errors === 0 ? 'No errors counted' : `${errors.toLocaleString('en-US')} ${errors === 1 ? 'error' : 'errors'} counted`}${state ? `, state ${state}` : ''}`,
    })),
    scrubs: (valueOf(health, 'health.scrubs') ?? []).map(({ name, type, state, finished_at: finishedAt }) => {
      const last = finishedAt ?? findScrub(saved, { name, type });
      const since = last ? `Last verified ${formatMoment(new Date(last))}` : 'Never verified, as far as Fleet knows';
      return { name, type, text: state === 'running' ? `${since}. A scrub runs now` : since };
    }),
    memory: memory && `${memory.corrected} corrected and ${memory.uncorrected} uncorrected errors since the last start`,
    temperatures: (valueOf(kernel, 'kernel.temperatures') ?? []).map(({ chip, label, degrees }) => ({
      name: `${chip}, ${label}`,
      value: `${degrees} °C`,
    })),
    /** Fleet changes nothing on its own machine, so the owner starts the tests there. */
    testCommands: target.isCentral ? listTestableDisks(disks).map((disk) => describeTestCommand(disk, 'short')) : [],
    isWatchedOnly: !target.isCentral && target.manageLevel !== 'manage',
  };
}
export type MachineHardware = NonNullable<ReturnType<typeof describeHardware>>;

/** Asks for both looks at the hardware. The worker does them within seconds, or when a job on the machine has ended. */
export const readHardwareNow = (
  database: Database,
  { machineId, actor }: { machineId: string; actor: string },
): ChangeResult<{ message: string }> =>
  database.transaction((transaction) => {
    const target = listCheckedMachines(transaction).find(({ id }) => id === machineId);
    if (!target) return { ok: false, problem: 'Fleet does not check this machine' };
    for (const taskKey of hardwareTasks) requestTask(transaction, { taskKey, machineId, actor });
    return {
      ok: true,
      message: target.isCentral
        ? `This machine looks at itself once an hour, and Fleet reads that answer now. For a new one, ${newAuditAdvice} again`
        : 'Fleet reads the hardware now. This can take 3 minutes',
    };
  });
