import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  diskHealth,
  event,
  job,
  machine,
  notification,
  scheduleRun,
  snapshot,
  sshAccess,
  taskRequest,
} from '../../src/server/database/schema';
import { describeHardware, readHardwareNow } from '../../src/server/hardware/describeHardware';
import { writeDailySummary } from '../../src/server/notifications/dailySummary';
import { planSelfTest } from '../../src/server/hardware/selfTests';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { acceptCheck, markOfDifference } from '../../src/server/checks/accept';
import { parseAudit, type CheckKey } from '../../src/shared';
import { checkHardware } from '../../src/worker/hardware/checkHardware';
import { checkKernel } from '../../src/worker/hardware/checkKernel';
import { startScript, testDisksShort } from '../../src/worker/hardware/testDisks';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

interface Recording {
  generated_at: string;
  sections: Record<string, Record<string, { status: string; value?: unknown; reason?: string }>>;
}
const readRecording = (name: string) =>
  JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')) as Recording;
/** From a test machine with a disk image with errors, an array without one disk, and a mount that became read-only. */
const damaged = readRecording('hardware-damaged');
/** Made up, because no test machine has failing hardware. */
const failing = readRecording('made-up-failing-hardware');
const { signal } = new AbortController();
const hour = 60 * 60 * 1000;

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machineId: string;
let audit: Recording;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T04:00:00Z') });
  audit = structuredClone(damaged);
  database = await createDatabase();
  fakes = createTemporaryDirectory();
  settings = parseWorkerSettings({
    NODE_ENV: 'test',
    FLEET_DATA_DIRECTORY: join(fakes, 'data'),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
  });
  mkdirSync(join(fakes, 'data'));
  await makeMissingFleetKeys(database, settings);
  machineId = prepareMachines(database).addMachine({
    name: 'atlas',
    lifecycle: 'active',
    manageLevel: 'manage',
    hosting: 'provider',
    alwaysOn: true,
  }).id;
  database
    .insert(sshAccess)
    .values({
      machineId,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** Stands in for the program of this name. What starts a test is the only input without the text of fleet-audit. */
function answer(recording: Recording | null = audit, started = 'state=started') {
  const file = join(fakes, 'ssh');
  const now = new Date().toISOString();
  writeFileSync(join(fakes, 'audit.json'), JSON.stringify(recording && { ...recording, generated_at: now }));
  writeFileSync(
    file,
    `#!/bin/sh\ncat > "${fakes}/input"\nif grep -q END_OF_PROGRAM "${fakes}/input"; then cp "${fakes}/input" "${fakes}/test"; echo ${started}; ` +
      `else ${recording ? `cat "${fakes}/audit.json"` : 'echo "Connection refused" >&2; exit 255'}; fi\n`,
  );
  chmodSync(file, 0o755);
}
const reading = () => ({ database, settings, signal, machineId });
const look = async (recording: Recording | null = audit) => {
  answer(recording);
  const outcomes = [await checkKernel(reading()), await checkHardware(reading())];
  return outcomes.filter(Boolean);
};
const laterBy = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);
/** What one look at the messages of the kernel found. It began anew and read all of the journal, unless `part` says something else. */
let lastCursor = 0;
const lookAtMessages = (messages: object[], part: object = {}) => ({
  after: null,
  cursor: `s=aa;i=${(lastCursor += 1)};t=1`,
  since: '2026-12-25T04:00:00Z',
  until: new Date().toISOString(),
  is_behind: false,
  first_at: '2026-12-01T00:00:00Z',
  lost_since: null,
  oldest_at: '2026-12-01T00:00:00Z',
  gaps: [],
  messages,
  mounted: [],
  ...part,
});
const change = (name: string, value: unknown) => {
  if (name === 'kernel.messages') {
    change('kernel.log', [lookAtMessages(value as object[])]);
    return;
  }
  const [section = '', check = ''] = name.split('.');
  audit.sections[section] = { ...audit.sections[section], [check]: { status: 'known', value } };
};
/** One entry of a list in the answer, to change it. */
interface Entry {
  name: string;
  errors: number;
  work_percent: number;
  health: { reallocated: number; self_test: { is_running: boolean } };
}
const listIn = (name: string) => {
  const [section = '', check = ''] = name.split('.');
  return audit.sections[section]?.[check]?.value as Entry[];
};
const entryIn = (check: string, name: string) => {
  const entry = listIn(check).find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`The recording has no ${name}`);
  return entry;
};
const findings = () =>
  Object.fromEntries(
    database
      .select()
      .from(checkResult)
      .all()
      .map(({ checkKey, status, differences }) => [
        checkKey.replace('hardware_', ''),
        differences?.length ? differences.map(({ severity, actual }) => `${severity}: ${actual}`) : status,
      ]),
  );
const meaningOf = (key: string) =>
  database
    .select()
    .from(checkResult)
    .where(eq(checkResult.checkKey, key))
    .get()
    ?.differences?.map(({ meaning }) => meaning)
    .join('\n');
const accept = (checkKey: CheckKey) => {
  const row = database.select().from(checkResult).where(eq(checkResult.checkKey, checkKey)).get();
  const seen = (row?.differences ?? []).map(markOfDifference);
  expect(acceptCheck(database, { machineId, checkKey, seen, reason: 'known' }, 'alex')).toEqual({ ok: true });
};
const everythingTold = () =>
  JSON.stringify([database.select().from(event).all(), database.select().from(notification).all()]);

describe('what a real machine with damage says', () => {
  it('reports the disk image with errors, the array without a disk and the read-only mount as critical', async () => {
    expect(await look()).toEqual([]);
    expect(findings()).toMatchObject({
      filesystems: expect.arrayContaining(['critical: Errors on /mnt/ext', 'critical: Errors on tank']) as string[],
      raid: ['critical: md0 (raid5) is not complete, 2 of 3 disks work'],
      read_only: ['critical: /mnt/ro became read-only', 'critical: /mnt/em became read-only'],
      disk_errors: ['critical: Repeated errors on dm-0'],
      crashes: ['warning: python3 was stopped for lack of memory, at a limit of its own'],
      scrubs: 'ok',
    });
    // Nothing there says anything about disks, memory and heat.
    expect(Object.keys(findings())).not.toEqual(expect.arrayContaining(['disks']));
    expect(Object.keys(findings())).not.toEqual(expect.arrayContaining(['memory']));
    for (const key of ['hardware_filesystems', 'hardware_raid', 'hardware_read_only', 'hardware_disk_errors']) {
      expect(meaningOf(key)).toContain('Check your backup first.');
    }
    expect(meaningOf('hardware_raid')).toContain('2 of 3 disks work. It is being rebuilt');
    expect(database.select().from(notification).all()).toHaveLength(2);
  });

  it('says that the provider manages the hardware of a virtual machine', async () => {
    await look();
    expect(describeHardware(database, machineId)).toMatchObject({
      owner: { title: 'The hardware is managed by the provider' },
      unseen: [expect.stringContaining('ext4 and XFS do not verify')],
    });
    database.update(machine).set({ hosting: 'home' }).run();
    expect(describeHardware(database, machineId)?.owner?.title).toContain('the machine that hosts this one');
  });

  it('reports nothing again while it stays, also when the numbers grow', async () => {
    await look();
    const events = database.select().from(event).all().length;
    laterBy(hour);
    listIn('kernel.filesystem_errors').forEach((entry) => {
      if (entry.errors > 0) entry.errors += 1;
    });
    entryIn('health.arrays', 'md0').work_percent = 90;
    await look();
    expect(database.select().from(event).all()).toHaveLength(events);
    expect(database.select().from(notification).all()).toHaveLength(2);
    expect(meaningOf('hardware_raid')).toContain('90% done');
  });

  it('ends the findings when it is repaired', async () => {
    await look();
    change(
      'kernel.mounts',
      listIn('kernel.mounts').map((mount) => ({ ...mount, is_read_only: false, is_stopped: false })),
    );
    change('kernel.messages', []);
    change('kernel.filesystem_errors', [
      {
        name: 'tank',
        identifier: null,
        type: 'zfs',
        device: null,
        errors: 0,
        last_error_at: null,
        lost_files: 0,
        state: 'ONLINE',
      },
    ]);
    change('health.arrays', [{ ...entryIn('health.arrays', 'md0'), working_members: 3, work: null }]);
    await look();
    expect(findings()).toEqual({
      read_only: 'ok',
      disk_errors: 'ok',
      filesystems: 'ok',
      crashes: 'ok',
      raid: 'ok',
      scrubs: 'ok',
    });
  });

  it('keeps what is open while the machine does not answer, and says nothing new', async () => {
    answer(null);
    await expect(checkKernel(reading())).rejects.toThrow('atlas: ');
    expect(findings()).toEqual({});
    await look();
    const before = findings();
    answer(null);
    await expect(checkKernel(reading())).rejects.toThrow('atlas: ');
    await expect(checkHardware(reading())).rejects.toThrow('atlas: ');
    expect(findings()).toMatchObject({ raid: before.raid, read_only: before.read_only });
  });

  it('takes a mount for read-only only when it should not be', async () => {
    const mount = {
      mount_point: '/data',
      type: 'ext4',
      device: 'sda2',
      wanted_read_only: true,
      is_read_only: true,
      is_stopped: false,
    };
    change('kernel.messages', []);
    change('kernel.mounts', [mount, { ...mount, mount_point: '/image', wanted_read_only: null }]);
    await look();
    expect(findings().read_only).toBe('ok');
    // Older kernels tell only by a message that a filesystem stopped itself. Before the last start the name was of another disk.
    const message = {
      kind: 'filesystem_stopped',
      subject: 'sda2',
      count: 1,
      first_at: '2027-01-01T03:20:00Z',
      last_at: '2027-01-01T03:20:00Z',
      last_message: 'EXT4-fs (sda2): Remounting filesystem read-only',
    };
    change('kernel.mounts', [{ ...mount, wanted_read_only: false, is_read_only: false }]);
    change('kernel.messages', [message]);
    await look();
    expect(findings().read_only).toEqual(['critical: /data became read-only']);
    change('kernel.messages', [{ ...message, last_at: '2026-12-31T00:00:00Z' }]);
    await look();
    expect(findings().read_only).toBe('ok');
  });
});

describe('failing hardware', () => {
  beforeEach(() => {
    audit = structuredClone(failing);
  });

  it('judges disks, memory and heat', async () => {
    await look();
    expect(findings()).toMatchObject({
      disks: [
        'critical: sda is failing',
        'critical: nvme0 is failing',
        'warning: sdb is worn',
        'warning: nvme0 is worn',
      ],
      disk_tests: ['critical: sda failed its self-test', 'critical: nvme0 failed its self-test'],
      raid: ['warning: The disks of md0 (raid1) differ'],
      disk_errors: ['critical: Repeated errors on sda'],
      memory: ['warning: New errors of the memory, all corrected'],
      temperature: ['warning: nvme, Composite is too hot', 'warning: The processor was too hot'],
    });
    expect(meaningOf('hardware_disks')).toContain('Example Disk 4TB');
  });

  it('writes no serial number into events, messages and logs', async () => {
    const log = vi.spyOn(process.stdout, 'write');
    await look();
    // After a day the critical findings are in the summary too.
    laterBy(25 * hour);
    database.transaction((transaction) => writeDailySummary(transaction));
    expect(everythingTold()).toContain('sda is failing');
    expect(everythingTold()).toContain('sdb is worn');
    expect(everythingTold()).toContain('Example Disk 4TB');
    expect(everythingTold()).not.toMatch(/EXAMPLE-/);
    expect(log.mock.calls.join('')).not.toMatch(/EXAMPLE-/);
  });

  it('writes a message for the provider with the serial numbers, and none for a machine at home', async () => {
    await look();
    const message = describeHardware(database, machineId)?.providerMessage;
    expect(message).toContain('sda: Example Disk 4TB, serial number EXAMPLE-SATA-0001, replaced sectors: 1,288');
    expect(message).toContain('critical medium error, dev sda');
    database.update(machine).set({ hosting: 'home' }).run();
    expect(describeHardware(database, machineId)).toMatchObject({ providerMessage: null, owner: null });
  });

  it('goes by what changed in the last 7 days, and not by old errors', async () => {
    const disk = entryIn('health.disks', 'sdc');
    change('health.disks', [disk]);
    await look();
    expect(findings().disks).toBe('ok');
    laterBy(24 * hour);
    disk.health.reallocated += 8;
    await look();
    expect(findings().disks).toEqual(['warning: sdc has new errors']);
    expect(meaningOf('hardware_disks')).toContain('8 more replaced sectors, now 16');
    expect(database.select().from(diskHealth).all()).toMatchObject([
      { checkedOn: '2027-01-01', reallocated: 8, serial: 'EXAMPLE-SAS-0001' },
      { checkedOn: '2027-01-02', reallocated: 16 },
    ]);
    laterBy(8 * 24 * hour);
    await look();
    expect(findings().disks).toBe('ok');
  });

  it('reports a disk that disappeared, and shows its serial number only on the page', async () => {
    const disks = listIn('health.disks');
    await look();
    change(
      'health.disks',
      disks.filter(({ name }) => !['sda', 'sdb', 'sdd'].includes(name)),
    );
    await look();
    expect(findings().disks).toEqual(expect.arrayContaining(['critical: sda is gone', 'warning: sdb is gone']));
    expect(findings().disks).not.toContain('critical: sdd is gone');
    expect(everythingTold()).not.toMatch(/EXAMPLE-/);
    const page = describeHardware(database, machineId);
    expect(page?.disks[0]).toMatchObject({
      name: 'sda',
      serial: 'EXAMPLE-SATA-0001',
      note: expect.any(String) as string,
    });
    expect(page?.providerMessage).toContain('sda, which is gone: Example Disk 4TB, serial number EXAMPLE-SATA-0001');
    // It is no other disk when it has another name, or when it gives no answer.
    const renamed = disks.map((disk) => (disk.name === 'sda' ? { ...disk, name: 'sdz' } : disk));
    change('health.disks', renamed);
    await look();
    expect(findings().disks).toContain('critical: sdz is failing');
    expect(String(findings().disks)).not.toContain('is gone');
    change(
      'health.disks',
      renamed.map((disk) =>
        disk.name === 'sdb' ? { ...disk, state: 'unreadable', serial: 'another', health: null } : disk,
      ),
    );
    await look();
    expect(String(findings().disks)).not.toContain('is gone');
  });

  it('reports an array and a pool that disappeared, and no array that only has another number', async () => {
    const array = entryIn('health.arrays', 'md0');
    const pool = {
      name: 'tank',
      identifier: null,
      type: 'zfs',
      device: null,
      errors: 0,
      last_error_at: null,
      lost_files: 0,
      state: 'ONLINE',
    };
    change('kernel.filesystem_errors', [pool]);
    change('health.arrays', [array]);
    await look();
    change('health.arrays', [{ ...array, name: 'md127', mismatches: 0 }]);
    await look();
    expect(findings().raid).toBe('ok');
    change('health.arrays', []);
    audit.sections.kernel = {
      ...audit.sections.kernel,
      filesystem_errors: { status: 'partial', value: [], problems: ['ZFS: timed out'] } as never,
    };
    await look();
    expect(findings().raid).toEqual(['critical: md127 (raid1) is gone']);
    expect(findings().filesystems).toBe('unknown');
    change('kernel.filesystem_errors', []);
    await look();
    expect(findings().filesystems).toEqual(['critical: tank is gone']);
  });

  it('says when an array has lost more disks than it can', async () => {
    const array = entryIn('health.arrays', 'md0');
    change('health.arrays', [
      { ...array, mismatches: 0, level: 'raid5', expected_members: 3, working_members: 1 },
      { ...array, mismatches: 0, name: 'md1', is_running: false, is_broken: true },
    ]);
    await look();
    expect(findings().raid).toEqual([
      'critical: md0 (raid5) has lost too many disks',
      'critical: md1 (raid1) has lost too many disks',
    ]);
    expect(meaningOf('hardware_raid')).not.toContain('still there');
  });

  it('judges memory and heat when the messages of the kernel cannot be read', async () => {
    audit.sections.kernel = {
      ...audit.sections.kernel,
      log: { status: 'unknown', reason: 'timed out' },
      memory_errors: { status: 'known', value: { corrected: 0, uncorrected: 5 } },
    };
    await look();
    expect(findings()).toMatchObject({
      memory: ['critical: Errors of the memory that could not be corrected'],
      temperature: ['warning: nvme, Composite is too hot'],
      disk_errors: 'unknown',
    });
  });

  it('takes the limit that counts for each sensor, and ends the finding only when it is clearly cooler', async () => {
    const sensor = { chip: 'spd5118', label: 'temp1', degrees: 57, high: 55, critical: 85 };
    const loose = { chip: 'nct6775', label: 'AUXTIN0', degrees: 108, high: 80, critical: null };
    change('kernel.messages', []);
    const isHot = async (degrees: number) => {
      change('kernel.temperatures', [{ ...sensor, degrees }, loose]);
      await look();
      return findings().temperature !== 'ok';
    };
    expect(await isHot(57)).toBe(false);
    expect(await isHot(84)).toBe(false);
    expect(await isHot(85)).toBe(true);
    expect(await isHot(81)).toBe(true);
    expect(await isHot(79)).toBe(false);
  });

  it('reports a disk that was reset repeatedly', async () => {
    const message = {
      kind: 'disk_reset',
      subject: 'ata1',
      count: 2,
      first_at: '2026-12-31T00:00:00Z',
      last_at: '2026-12-31T00:00:00Z',
      last_message: 'ata1: hard resetting link',
    };
    change('kernel.messages', [message]);
    await look();
    expect(findings().disk_errors).toBe('ok');
    change('kernel.messages', [{ ...message, count: 3 }]);
    await look();
    expect(findings().disk_errors).toEqual(['warning: ata1 did not answer repeatedly']);
  });

  it('tells two disks with the same serial number apart', async () => {
    const disk = entryIn('health.disks', 'sdc');
    change('health.disks', [disk, { ...disk, name: 'sdx', health: { ...disk.health, reallocated: 0 } }]);
    await look();
    laterBy(hour);
    await look();
    expect(findings().disks).toBe('ok');
  });

  it('says why nothing is known about the disks of a physical machine', async () => {
    audit.sections.health = { ...audit.sections.health, disks: { status: 'unknown', reason: 'not installed' } };
    await look();
    expect(describeHardware(database, machineId)?.unseen.join()).toContain('sudo apt install smartmontools');
  });

  it('does not wake a disk, and keeps what is known about it', async () => {
    const disks = listIn('health.disks');
    await look();
    change(
      'health.disks',
      disks.map((disk) => (disk.name === 'sda' ? { ...disk, state: 'asleep', health: null } : disk)),
    );
    await look();
    expect(findings().disks).toContain('critical: sda is failing');
    expect(findings().disk_tests).toContain('critical: sda failed its self-test');
  });

  it('counts corrected errors of the memory from zero after a start', async () => {
    change('kernel.messages', []);
    await look();
    expect(findings().memory).toBe('ok');
    change('kernel.boot', { id: 'another', started_at: '2026-12-31T11:00:00Z', stopped_in_order: false });
    change('kernel.memory_errors', { corrected: 1, uncorrected: 0 });
    laterBy(hour);
    await look();
    expect(findings().memory).toEqual(['warning: New errors of the memory, all corrected']);
    change('kernel.memory_errors', { corrected: 1, uncorrected: 1 });
    await look();
    expect(findings().memory).toEqual([
      'critical: Errors of the memory that could not be corrected',
      'warning: New errors of the memory, all corrected',
    ]);
  });
});

describe('restarts and scrubs', () => {
  const restart = (id: string, isInOrder: boolean | null, isBySetup?: boolean) => {
    laterBy(hour);
    audit.generated_at = new Date().toISOString();
    change('kernel.boot', {
      id,
      started_at: new Date(Date.now() - hour / 2).toISOString(),
      stopped_in_order: isInOrder,
      ...(isBySetup !== undefined && { started_by_setup: isBySetup }),
    });
  };
  beforeEach(() => change('kernel.messages', []));

  it('reports a restart that Fleet did not start, for 7 days', async () => {
    await look();
    expect(findings().crashes).toBe('ok');
    restart('second', false);
    await look();
    expect(findings().crashes).toEqual([expect.stringContaining('warning: Stopped suddenly and started again, ')]);
    laterBy(8 * 24 * hour);
    await look();
    expect(findings().crashes).toBe('ok');
  });

  it.each([
    [true, true, 'ok'],
    [null, true, 'ok'],
    // The power failed while the installer waited for its restart.
    [false, true, [expect.stringContaining('Stopped suddenly and started again')]],
    [true, false, [expect.stringContaining('Restarted in order, but not by Fleet')]],
  ])('knows a restart of the installer: in order %s, by the installer %s', async (isInOrder, isBySetup, expected) => {
    await look();
    restart('second', isInOrder, isBySetup);
    await look();
    expect(findings().crashes).toEqual(expected);
  });

  it('forgets a restart when the machine says later that it was the installer', async () => {
    await look();
    restart('second', true);
    await look();
    expect(findings().crashes).not.toBe('ok');
    restart('second', true, true);
    await look();
    expect(findings().crashes).toBe('ok');
  });

  it('reports none while a job worked on the machine, and none of a machine that is not always on', async () => {
    await look();
    restart('second', true);
    const at = new Date(Date.now() - hour / 2);
    database
      .insert(job)
      .values({ machineId, type: 'restart_machine', status: 'succeeded', startedAt: at, finishedAt: at })
      .run();
    await look();
    expect(findings().crashes).toBe('ok');
    database.update(machine).set({ alwaysOn: false }).run();
    restart('third', false);
    await look();
    expect(findings().crashes).toBe('ok');
  });

  it('wants a scrub every 35 days, and remembers the last one when a rebuild took its place', async () => {
    const scrub = { name: 'tank', type: 'zfs', state: 'finished', finished_at: '2026-12-20T00:00:00Z', errors: 0 };
    change('health.scrubs', [scrub]);
    await look();
    expect(findings().scrubs).toBe('ok');
    change('health.scrubs', [{ ...scrub, state: 'replaced', finished_at: null, errors: null }]);
    await look();
    expect(findings().scrubs).toBe('ok');
    laterBy(30 * 24 * hour);
    await look();
    expect(findings().scrubs).toEqual(['warning: tank was not verified in the last 35 days']);
  });
});

describe('what was read before and cannot be read now', () => {
  beforeEach(() => {
    audit = structuredClone(failing);
  });
  const withoutProgram = () => {
    audit.sections.health = { ...audit.sections.health, disks: { status: 'unknown', reason: 'not installed' } };
  };
  const disksOf = (...names: string[]) => names.map((name) => entryIn('health.disks', name));

  it('keeps the findings about disks when smartctl is gone, and tells nothing again when it is back', async () => {
    await look();
    const [before, told] = [findings(), everythingTold()];
    const all = listIn('health.disks');
    withoutProgram();
    await look();
    expect(findings()).toMatchObject({ disks: before.disks, disk_tests: before.disk_tests });
    expect(everythingTold()).toBe(told);
    const results = database.select().from(checkResult).where(eq(checkResult.checkKey, 'hardware_disks')).all();
    expect(results[0]?.actual).toMatchObject({ problem: expect.stringContaining('health.disks') as string });
    database.update(machine).set({ virtualization: 'kvm' }).run();
    const page = describeHardware(database, machineId);
    expect(page?.owner).toBeNull();
    expect(page?.unseen.join()).toContain('smartmontools');
    change('health.disks', all);
    await look();
    expect(everythingTold()).toBe(told);
  });

  it('says that a check without findings cannot be read any more', async () => {
    change('health.disks', disksOf('sdc'));
    change('kernel.messages', []);
    change('kernel.memory_errors', { corrected: 0, uncorrected: 0 });
    change('kernel.temperatures', [{ chip: 'coretemp', label: 'x', degrees: 40, high: 80, critical: 100 }]);
    await look();
    expect(findings()).toMatchObject({ disks: 'ok', memory: 'ok', temperature: 'ok' });
    withoutProgram();
    audit.sections.kernel = {
      ...audit.sections.kernel,
      memory_errors: { status: 'unknown', reason: 'not installed' },
      temperatures: { status: 'unknown', reason: 'not installed' },
    };
    await look();
    expect(findings()).toMatchObject({ disks: 'unknown', memory: 'unknown', temperature: 'unknown' });
  });

  it('keeps the findings of a disk that says nothing about its health any more', async () => {
    const [sda] = disksOf('sda');
    change('health.disks', [sda]);
    await look();
    const before = findings();
    change('health.disks', [{ ...sda, state: 'unsupported', health: null }]);
    await look();
    expect(findings()).toMatchObject({ disks: before.disks, disk_tests: before.disk_tests });
    database.update(machine).set({ virtualization: 'kvm' }).run();
    expect(describeHardware(database, machineId)?.owner).toBeNull();
  });

  it('keeps open findings for longer than 90 days, and forgets a check without one', async () => {
    change('kernel.mounts', []);
    await look();
    const before = findings();
    expect(before.read_only).toBe('ok');
    audit.sections.kernel = { ...audit.sections.kernel, mounts: { status: 'unknown', reason: 'not installed' } };
    audit.sections.health = {
      ...audit.sections.health,
      disks: { status: 'unknown', reason: 'not installed' },
      arrays: { status: 'unknown', reason: 'not installed' },
    };
    for (let round = 0; round < 4; round += 1) {
      await look();
      laterBy(31 * 24 * hour);
    }
    await look();
    expect(findings()).toMatchObject({ disks: before.disks, raid: before.raid });
    expect(findings().read_only).toBeUndefined();
    expect(everythingTold()).not.toContain('No longer checked');
  });

  it('takes a disk that stops saying how it is for no better than before', async () => {
    const [sda, sdb] = disksOf('sda', 'sdb');
    change('health.disks', [sda, sdb]);
    await look();
    const before = findings().disks;
    expect(before).toEqual(['critical: sda is failing', 'warning: sdb is worn']);
    const silent = { passed: null, failing: [], warnings: [], wear_percent: null, temperature: null };
    change(
      'health.disks',
      [sda, sdb].map((disk) => ({ ...disk, health: { ...disk?.health, ...silent } })),
    );
    await look();
    expect(findings().disks).toEqual(before);
  });

  it('keeps the findings about a place that is not mounted any more', async () => {
    const place = { ...listIn('kernel.mounts')[0], mount_point: '/mnt/data', device: 'sdq1', is_stopped: true };
    change('kernel.mounts', [place]);
    change('kernel.messages', []);
    change('kernel.filesystem_errors', [
      {
        name: '/mnt/data',
        identifier: null,
        type: 'ext4',
        device: 'sdq1',
        errors: 2,
        last_error_at: null,
        lost_files: 0,
        state: null,
      },
    ]);
    await look();
    const { read_only: readOnly, filesystems } = findings();
    expect([readOnly, filesystems]).toEqual([
      ['critical: /mnt/data became read-only'],
      ['critical: Errors on /mnt/data'],
    ]);
    change('kernel.mounts', []);
    change('kernel.filesystem_errors', []);
    await look();
    expect(findings()).toMatchObject({ read_only: readOnly, filesystems });
  });

  it('knows a sleeping disk under another name', async () => {
    const [sda, sdb] = disksOf('sda', 'sdb');
    change('health.disks', [sda, sdb]);
    await look();
    change('health.disks', [{ ...sda, name: 'sdz', state: 'asleep', health: null }, sdb]);
    await look();
    expect(findings().disks).toEqual(['critical: sda is failing', 'warning: sdb is worn']);
    // Another sleeping disk that took its name hides nothing.
    change('health.disks', [{ ...sdb, name: 'sda', state: 'asleep', health: null }]);
    await look();
    expect(findings().disks).toContain('critical: sda is gone');
    expect(findings().disks).not.toContain('warning: sdb is gone');
  });

  it('reports only the one that is gone of two disks with the same serial number', async () => {
    const [sdc] = disksOf('sdc');
    const twin = { ...sdc, name: 'sdx' };
    change('health.disks', [sdc, twin]);
    await look();
    change('health.disks', [twin]);
    await look();
    expect(findings().disks).toEqual(['warning: sdc is gone']);
    // The counters of the other one go on.
    change('health.disks', [{ ...twin, health: { ...sdc?.health, reallocated: 20 } }]);
    await look();
    expect(findings().disks).toEqual(['warning: sdx has new errors', 'warning: sdc is gone']);
  });

  it('says the truth about a counter that was set back', async () => {
    const [sdc] = disksOf('sdc');
    const withCount = (reallocated: number) =>
      change('health.disks', [{ ...sdc, health: { ...sdc?.health, reallocated } }]);
    for (const reallocated of [0, 1288, 0]) {
      withCount(reallocated);
      await look();
    }
    expect(meaningOf('hardware_disks')).toContain('1288 more replaced sectors, now 0 because its counter was set back');
  });
});

describe('arrays and pools by their identifier', () => {
  it('reports a lost array while another one of its level gets a new number', async () => {
    const array = { ...entryIn('health.arrays', 'md0'), level: 'raid1', expected_members: 2, working_members: 2 };
    change('health.arrays', [
      { ...array, name: 'md1', identifier: 'one' },
      { ...array, name: 'md2', identifier: 'two' },
    ]);
    await look();
    expect(findings().raid).toBe('ok');
    change('health.arrays', [{ ...array, name: 'md127', identifier: 'two' }]);
    await look();
    expect(findings().raid).toEqual(['critical: md1 (raid1) is gone']);
    // Without an answer about the identifier the name has to do.
    change('health.arrays', [{ ...array, name: 'md127', identifier: null }]);
    await look();
    expect(findings().raid).toEqual(['critical: md1 (raid1) is gone']);
  });

  it('knows a pool under another name', async () => {
    const pool = {
      name: 'tank',
      identifier: '12',
      type: 'zfs',
      device: null,
      errors: 0,
      last_error_at: null,
      lost_files: 0,
      state: 'ONLINE',
    };
    change('kernel.messages', []);
    change('kernel.filesystem_errors', [pool]);
    await look();
    change('kernel.filesystem_errors', [{ ...pool, name: 'data' }]);
    await look();
    expect(findings().filesystems).toBe('ok');
    change('kernel.filesystem_errors', [{ ...pool, identifier: '13' }]);
    await look();
    expect(findings().filesystems).toEqual(['critical: data is gone']);
  });
});

describe('the command for a scrub', () => {
  const show = async (name: string) => {
    change('health.scrubs', [{ name, type: 'btrfs', state: 'never', finished_at: null, errors: null }]);
    await look();
    return meaningOf('hardware_scrubs') ?? '';
  };

  it.each(['/mnt/bt;$(touch PWNED)x', "/mnt/it's `touch PWNED`", '/mnt/two words && touch PWNED', '/mnt/"$HOME"'])(
    'stays one harmless command with %s',
    async (name) => {
      const command = /sudo (btrfs .*)$/.exec(await show(name))?.[1] ?? '';
      const directory = createTemporaryDirectory();
      const said = execFileSync('sh', ['-c', `btrfs() { printf '%s\\n' "$@"; }; ${command}`], {
        cwd: directory,
        encoding: 'utf8',
      });
      expect(said).toBe(`scrub\nstart\n${name}\n`);
      expect(existsSync(join(directory, 'PWNED'))).toBe(false);
    },
  );

  it.each(['/mnt/a\nreboot', '/mnt/\u202ex', '/mnt/\u001b[2J'])(
    'is left out for a name that cannot be shown: %j',
    async (name) => {
      expect(await show(name)).not.toContain('sudo');
    },
  );
});

describe('sequences that once lost or invented a finding', () => {
  const disks = (...list: [name: string, serial: string, recorded: string, state?: string][]) =>
    change(
      'health.disks',
      list.map(([name, serial, recorded, state = 'read']) => {
        const disk = { ...entryIn('health.disks', recorded), name, serial, state };
        return state === 'read' ? disk : { ...disk, health: null };
      }),
    );
  let recorded: Recording;
  beforeEach(() => {
    audit = structuredClone(failing);
    recorded = structuredClone(failing);
  });
  const show = async (...list: Parameters<typeof disks>) => {
    audit = structuredClone(recorded);
    disks(...list);
    await look();
    return findings().disks;
  };

  it('reports a dead disk although a USB stick has its name now', async () => {
    await show(['sda', 'A', 'sdc'], ['sdb', 'B', 'sda'], ['sdc', 'USB', 'sdc', 'unsupported']);
    expect(await show(['sda', 'A', 'sdc'], ['sdb', 'USB', 'sdc', 'unsupported'])).toEqual(['critical: sdb is gone']);
  });

  it('counts two disks with the same serial number when their names move', async () => {
    await show(['sda', 'S', 'sdc'], ['sdb', 'S', 'sdc']);
    expect(await show(['sdb', 'S', 'sdc'], ['sdc', 'S', 'sdc'])).toBe('ok');
    expect(await show(['sdc', 'S', 'sdc'])).toEqual(['warning: sdb is gone']);
  });

  it.each(['read', 'asleep'])(
    'keeps the findings of a disk when another one with its serial number comes: %s',
    async (state) => {
      await show(['sda', 'S', 'sda']);
      const told = everythingTold();
      expect(await show(['sda', 'S', 'sda', state], ['sdx', 'S', 'sdc'])).toEqual(['critical: sda is failing']);
      expect(everythingTold()).toBe(told);
    },
  );

  it('reports an array once when one look could not read its identifier', async () => {
    const array = { ...entryIn('health.arrays', 'md0'), identifier: 'one' };
    for (const list of [[array], [{ ...array, identifier: null }], []]) {
      change('health.arrays', list);
      await look();
    }
    expect(findings().raid).toEqual([`critical: md0 (${(array as unknown as { level: string }).level}) is gone`]);
  });

  it('makes no finding of a virtual machine that loses smartmontools', async () => {
    await show(['sda', 'V', 'sdc', 'unsupported']);
    audit.sections.health = { ...audit.sections.health, disks: { status: 'unknown', reason: 'not installed' } };
    await look();
    expect(findings()).not.toHaveProperty('disks');
  });

  it('does not say that sectors which were written again are a counter that was set back', async () => {
    const [disk] = [entryIn('health.disks', 'sdc')];
    for (const pending of [0, 8, 0]) {
      change('health.disks', [{ ...disk, health: { ...disk.health, pending } }]);
      await look();
    }
    expect(meaningOf('hardware_disks')).toContain('8 more');
    expect(meaningOf('hardware_disks')).not.toContain('set back');
  });

  it('survives a pool with the name of a part of every object', async () => {
    change('health.scrubs', [{ name: 'constructor', type: 'zfs', state: 'never', finished_at: null, errors: null }]);
    await look();
    expect(findings().scrubs).toEqual(['warning: constructor was not verified in the last 35 days']);
    expect(describeHardware(database, machineId)?.scrubs[0]?.text).toContain('Never verified');
  });
});

describe('the identity of a thing', () => {
  const show = async (check: string, list: object[]) => {
    change(check, list);
    await look();
  };
  const recordedArrays = damaged.sections.health?.arrays?.value as Entry[];
  const array = (name: string, identifier: string | null, working = 2) => ({
    ...recordedArrays[0],
    level: 'raid1',
    name,
    identifier,
    mismatches: 0,
    expected_members: 2,
    working_members: working,
  });
  const disk = (name: string, serial: string | null, recorded: string, state = 'read') => {
    const found = recordedDisk(recorded);
    return { ...found, name, serial, state, health: state === 'read' ? found.health : null };
  };
  const recordedDisks = failing.sections.health?.disks?.value as Entry[];
  const recordedDisk = (name: string) => {
    const found = recordedDisks.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`The recording has no ${name}`);
    return found;
  };
  const problemOf = (key: string) =>
    database.select().from(checkResult).where(eq(checkResult.checkKey, key)).get()?.actual;

  it('tells of a degraded array once when it gets another number, and keeps an accepted one', async () => {
    await show('health.arrays', [array('md0', 'u1', 1)]);
    const told = everythingTold();
    await show('health.arrays', [array('md127', 'u1', 1)]);
    expect(findings().raid).toEqual(['critical: md127 (raid1) is not complete, 1 of 2 disks work']);
    expect(everythingTold()).toBe(told);
    accept('hardware_raid');
    await show('health.arrays', [array('md5', 'u1', 1)]);
    expect(findings().raid).toBe('ok');
    // Something worse is news.
    await show('health.arrays', [{ ...array('md5', 'u1', 0), is_broken: true }]);
    expect(findings().raid).toEqual(['critical: md5 (raid1) has lost too many disks']);
  });

  it('tells of each further disk that an accepted array loses', async () => {
    const raid6 = (working: number, name = 'md0') => ({
      ...array(name, 'u6', working),
      level: 'raid6',
      expected_members: 6,
    });
    await show('health.arrays', [raid6(5)]);
    accept('hardware_raid');
    await show('health.arrays', [raid6(5, 'md127')]);
    expect(findings().raid).toBe('ok');
    const told = everythingTold();
    await show('health.arrays', [raid6(4)]);
    expect(findings().raid).toEqual(['critical: md0 (raid6) is not complete, 4 of 6 disks work']);
    expect(everythingTold()).not.toBe(told);
  });

  it('tells of an accepted pool that gets worse, and not of each new error', async () => {
    const pool = (errors: number, state = 'ONLINE', lostFiles = 0) => ({
      ...entryIn('kernel.filesystem_errors', 'tank'),
      identifier: '7',
      errors,
      state,
      lost_files: lostFiles,
    });
    change('kernel.messages', []);
    await show('kernel.filesystem_errors', [pool(2)]);
    accept('hardware_filesystems');
    await show('kernel.filesystem_errors', [pool(9)]);
    expect(findings().filesystems).toBe('ok');
    for (const worse of [pool(9, 'DEGRADED'), pool(10), pool(9, 'ONLINE', 1)]) {
      await show('kernel.filesystem_errors', [worse]);
      expect(findings().filesystems).toEqual(['critical: Errors on tank']);
    }
  });

  it('accepts only the state that the owner saw', async () => {
    const pool = { ...entryIn('kernel.filesystem_errors', 'tank'), identifier: '7', lost_files: 0 };
    change('kernel.messages', []);
    await show('kernel.filesystem_errors', [{ ...pool, errors: 2, state: 'ONLINE' }]);
    const row = () => database.select().from(checkResult).where(eq(checkResult.checkKey, 'hardware_filesystems')).get();
    const seen = (row()?.differences ?? []).map(markOfDifference);
    await show('kernel.filesystem_errors', [{ ...pool, errors: 2, state: 'DEGRADED' }]);
    const acceptance = { machineId, checkKey: 'hardware_filesystems' as const, seen, reason: 'known' };
    expect(acceptCheck(database, acceptance, 'alex').ok).toBe(false);
  });

  it('tells of a pool with errors once when it gets another name, also about its scrubs', async () => {
    const pool = (name: string) => ({ ...entryIn('kernel.filesystem_errors', 'tank'), name, identifier: '7' });
    const scrub = (name: string) => ({ name, type: 'zfs', state: 'never', finished_at: null, errors: null });
    change('kernel.messages', []);
    change('health.scrubs', [scrub('tank')]);
    await show('kernel.filesystem_errors', [pool('tank')]);
    const told = everythingTold();
    change('health.scrubs', [scrub('data')]);
    await show('kernel.filesystem_errors', [pool('data')]);
    expect(findings()).toMatchObject({
      filesystems: ['critical: Errors on data'],
      scrubs: ['warning: data was not verified in the last 35 days'],
    });
    expect(everythingTold()).toBe(told);
  });

  it('tells of a failing disk once when it gets another name', async () => {
    await show('health.disks', [disk('sda', 'X', 'sda')]);
    const told = everythingTold();
    await show('health.disks', [disk('sdb', 'X', 'sda')]);
    expect(findings()).toMatchObject({
      disks: ['critical: sdb is failing'],
      disk_tests: ['critical: sdb failed its self-test'],
    });
    expect(everythingTold()).toBe(told);
  });

  it('takes the one that is gone of two disks with one serial number for the failing one', async () => {
    await show('health.disks', [disk('sda', 'S', 'sda'), disk('sdb', 'S', 'sdc')]);
    await show('health.disks', [disk('sda', 'S', 'sdc')]);
    expect(findings().disks).toEqual(['critical: sdb is gone']);
    expect(meaningOf('hardware_disks')).toContain('Another disk has the same serial number');
  });

  it('does not say that a disk is gone when another one sleeps and does not say which it is', async () => {
    await show('health.disks', [disk('sda', 'X', 'sda'), disk('sdb', 'Y', 'sdc')]);
    const told = everythingTold();
    await show('health.disks', [disk('sda', 'Y', 'sdc'), disk('sdb', 'wwn-X', 'sda', 'asleep')]);
    expect(findings()).toMatchObject({
      disks: ['critical: sda is failing'],
      disk_tests: ['critical: sda failed its self-test'],
    });
    expect(problemOf('hardware_disks')).toMatchObject({ notChecked: expect.stringContaining('cannot tell') as string });
    expect(everythingTold()).toBe(told);
    await show('health.disks', [disk('sda', 'Y', 'sdc'), disk('sdb', 'X', 'sda')]);
    expect(findings().disks).toEqual(['critical: sdb is failing']);
    expect(everythingTold()).toBe(told);
  });

  it('says that a disk is gone beside one that always slept', async () => {
    const sleeper = disk('sdb', 'wwn-Z', 'sdc', 'asleep');
    await show('health.disks', [disk('sda', 'X', 'sda'), sleeper]);
    await show('health.disks', [sleeper]);
    expect(findings().disks).toEqual(['critical: sda is gone']);
  });

  it.each(['sda', 'sdb'])(
    'says that a disk is gone beside one that never gives its serial number, now %s',
    async (name) => {
      const other = name === 'sda' ? 'sdb' : 'sda';
      const disks = [disk('sda', 'X', 'sda'), disk('sdb', 'Y', 'sdc'), disk('sdc', null, 'sdc', 'unreadable')];
      await show('health.disks', disks);
      await show('health.disks', [disk(other, 'Y', 'sdc'), disk(name, null, 'sdc', 'unreadable')]);
      expect(findings().disks).toContain('critical: sda is gone');
      // One more of them can be the lost one.
      await show('health.disks', disks);
      await show('health.disks', [disks[1] ?? {}, disks[2] ?? {}, disk('sdd', null, 'sdc', 'unreadable')]);
      expect(problemOf('hardware_disks')).toMatchObject({
        notChecked: expect.stringContaining('cannot tell') as string,
      });
    },
  );

  it('gives no array the identity of another one that is there', async () => {
    await show('health.arrays', [array('md0', 'A', 1), array('md1', 'B')]);
    const told = everythingTold();
    await show('health.arrays', [array('md0', null), array('md1', 'A', 1)]);
    expect(findings().raid).toEqual(['critical: md1 (raid1) is not complete, 1 of 2 disks work']);
    await show('health.arrays', [array('md0', 'B'), array('md1', 'A', 1)]);
    expect(everythingTold()).toBe(told);
  });

  it('cannot tell which array is gone when two do not say which they are', async () => {
    await show('health.arrays', [array('md0', 'A'), array('md1', 'B')]);
    await show('health.arrays', [array('md7', null), array('md8', null)]);
    expect(findings().raid).toBe('unknown');
    await show('health.arrays', [array('md7', 'A')]);
    expect(findings().raid).toEqual(['critical: md1 (raid1) is gone']);
  });

  it('keeps an array that gets its identifier later', async () => {
    await show('health.arrays', [array('md0', null, 1)]);
    const told = everythingTold();
    await show('health.arrays', [array('md0', 'A', 1)]);
    await show('health.arrays', [array('md9', 'A', 1)]);
    expect(everythingTold()).toBe(told);
  });
});

describe('what the owner accepted, and what got better', () => {
  const show = async (values: Record<string, unknown>) => {
    laterBy(hour);
    for (const [name, value] of Object.entries(values)) change(name, value);
    await look();
  };
  const mountOf = (device: string, more: object = {}) => ({
    mount_point: '/data',
    type: 'ext4',
    device,
    wanted_read_only: false,
    is_read_only: false,
    is_stopped: false,
    ...more,
  });
  const ext4 = (errors: number, device = 'sdb1') => ({
    name: '/data',
    identifier: null,
    type: 'ext4',
    device,
    errors,
    last_error_at: null,
    lost_files: 0,
    state: null,
  });
  const errorOn = (subject: string) => ({
    kind: 'filesystem_error',
    subject,
    count: 1,
    first_at: '2027-01-01T03:59:00Z',
    last_at: '2027-01-01T03:59:00Z',
    last_message: `EXT4-fs error (device ${subject})`,
  });
  const unmounted = { 'kernel.mounts': [], 'kernel.filesystem_errors': [] };
  const mounted = (errors: number, device = 'sdb1') => ({
    'kernel.mounts': [mountOf(device)],
    'kernel.filesystem_errors': [ext4(errors, device)],
  });
  const messagesSent = () => database.select().from(notification).all().length;
  beforeEach(() => {
    audit.sections.health = {};
    change('kernel.messages', []);
  });

  it.each([
    { how: 'without', messages: [] },
    { how: 'with', messages: [errorOn('sdb1')] },
  ])('covers no errors of another disk at the same place, $how a message', async ({ messages }) => {
    await show({ 'kernel.messages': messages, ...mounted(3) });
    await show(unmounted);
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
    accept('hardware_filesystems');
    await look();
    expect(findings().filesystems).toBe('ok');
    const sent = messagesSent();
    await show(mounted(7, 'sdc1'));
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
    expect(messagesSent()).toBe(sent + 1);
  });

  it('covers no errors of the memory that are counted after its counter was gone', async () => {
    await show({ 'kernel.memory_errors': { corrected: 0, uncorrected: 3 } });
    audit.sections.kernel = { ...audit.sections.kernel, memory_errors: { status: 'absent' } };
    await look();
    expect(findings().memory).toHaveLength(1);
    accept('hardware_memory');
    const sent = messagesSent();
    await look();
    expect(messagesSent()).toBe(sent);
    await show({ 'kernel.memory_errors': { corrected: 0, uncorrected: 40 } });
    expect(findings().memory).toHaveLength(1);
    expect(messagesSent()).toBe(sent + 1);
  });

  it('covers no new filesystem that stops itself where an old one did', async () => {
    await show({ 'kernel.mounts': [mountOf('sdb1', { is_stopped: true })] });
    await show({ 'kernel.mounts': [] });
    expect(findings().read_only).toEqual(['critical: /data became read-only']);
    accept('hardware_read_only');
    const sent = messagesSent();
    await show({ 'kernel.mounts': [mountOf('sdc1', { is_stopped: true })] });
    expect(findings().read_only).toEqual(['critical: /data became read-only']);
    expect(messagesSent()).toBe(sent + 1);
  });

  const recordedDisks = failing.sections.health?.disks?.value as (Entry & { health: object })[];
  const [healthy] = recordedDisks.filter(({ name }) => name === 'sdc');
  const sda = (health: object) => ({ ...healthy, name: 'sda', serial: 'A', health: { ...healthy?.health, ...health } });
  it.each([
    { what: 'a failing disk', bad: { passed: false }, good: { passed: true }, text: 'critical: sda is failing' },
    {
      what: 'a hot disk',
      bad: { temperature: 70, temperature_limit: 60 },
      good: { temperature: 30, temperature_limit: 60 },
      text: 'warning: sda is too hot',
    },
  ])('ends $what beside one that can never be read, and tells it again', async ({ bad, good, text }) => {
    const unreadable = { ...healthy, name: 'sdb', serial: null, state: 'unreadable', problem: 'timeout', health: null };
    const events = () => database.select().from(event).all().length;
    await show({ 'health.disks': [sda(bad), unreadable] });
    expect(findings().disks).toEqual([text]);
    await show({ 'health.disks': [sda(good), unreadable] });
    expect(findings().disks).toBe('unknown');
    const row = database.select().from(checkResult).where(eq(checkResult.checkKey, 'hardware_disks')).get();
    expect(row?.actual).toMatchObject({ problem: null, notChecked: 'sdb: timeout' });
    await show({ 'health.disks': [sda(bad), unreadable] });
    accept('hardware_disks');
    await show({ 'health.disks': [sda(good), unreadable] });
    const before = events();
    await show({ 'health.disks': [sda(bad), unreadable] });
    expect(findings().disks).toEqual([text]);
    expect(events()).toBe(before + 1);
  });

  const recordedArray = (damaged.sections.health?.arrays?.value as Entry[] | undefined)?.[0];
  it.each(['unreadable', 'unsupported'])(
    'warns after a day of a disk that answered before and is %s now',
    async (state) => {
      const silent = { ...sda({}), state, problem: 'timeout', health: null };
      const never = { ...healthy, name: 'sdb', serial: 'B', state, problem: 'timeout', health: null };
      await show({ 'health.disks': [sda({}), never] });
      await show({ 'health.disks': [silent, never] });
      expect(findings().disks).toBe('unknown');
      laterBy(24 * hour);
      await look();
      expect(findings().disks).toEqual(['warning: sda gives no answer any more']);
      await show({ 'health.disks': [sda({}), never] });
      expect(JSON.stringify(findings().disks)).not.toContain('gives no answer');
    },
  );

  const raid6 = (working: number, more: object = {}) => ({
    'health.arrays': [
      {
        ...recordedArray,
        level: 'raid6',
        name: 'md0',
        identifier: 'u6',
        failed: [],
        mismatches: 0,
        expected_members: 6,
        working_members: working,
        ...more,
      },
    ],
  });
  const pool = (errors: number, state: string) => ({
    'kernel.filesystem_errors': [{ ...ext4(errors), name: 'tank', identifier: '7', type: 'zfs', device: null, state }],
  });
  const repairs: { what: string; key: CheckKey; worse: Record<string, unknown>; better: Record<string, unknown> }[] = [
    { what: 'an array with one more disk', key: 'hardware_raid', worse: raid6(4), better: raid6(5) },
    {
      what: 'an array that starts again',
      key: 'hardware_raid',
      worse: raid6(5, { is_running: false }),
      better: raid6(5),
    },
    {
      what: 'a pool that is online again',
      key: 'hardware_filesystems',
      worse: pool(5, 'DEGRADED'),
      better: pool(5, 'ONLINE'),
    },
    { what: 'ext4 with fewer errors', key: 'hardware_filesystems', worse: mounted(100), better: mounted(2) },
  ];
  const stateOf = (key: CheckKey) =>
    database.select().from(checkResult).where(eq(checkResult.checkKey, key)).get()?.differences?.[0]?.state;

  it.each(repairs)(
    'does not tell $what as a new finding, only when it gets worse again',
    async ({ key, worse, better }) => {
      await show(worse);
      const before = { told: everythingTold(), state: stateOf(key) };
      await show(better);
      expect(stateOf(key)).toBeDefined();
      expect(stateOf(key)).not.toBe(before.state);
      expect(everythingTold()).toBe(before.told);
      const sent = messagesSent();
      await show(worse);
      expect(messagesSent()).toBe(sent + 1);
    },
  );

  it.each(repairs)('keeps $what accepted, but not when it gets worse again', async ({ key, worse, better }) => {
    await show(worse);
    accept(key);
    await show(better);
    const name = key.replace('hardware_', '');
    expect(findings()[name]).toBe('ok');
    await show(worse);
    expect(findings()[name]).toHaveLength(1);
  });

  it('covers no other disk at the same place, also with fewer errors', async () => {
    await show(mounted(100));
    accept('hardware_filesystems');
    await show(unmounted);
    await show(mounted(7, 'sdc1'));
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
  });

  it('tells of an accepted array that starts with one disk less', async () => {
    await show(raid6(5, { is_running: false }));
    accept('hardware_raid');
    await show(raid6(4));
    expect(findings().raid).toEqual(['critical: md0 (raid6) is not complete, 4 of 6 disks work']);
  });

  it.each(['is not mounted', 'has no list of mounts'])('tells of errors once when the first look %s', async (how) => {
    await show(mounted(0));
    if (how === 'is not mounted') await show({ 'kernel.messages': [errorOn('sdb1')], ...unmounted });
    else {
      change('kernel.filesystem_errors', []);
      change('kernel.messages', [errorOn('sdb1')]);
      audit.sections.kernel = { ...audit.sections.kernel, mounts: { status: 'unknown', reason: 'timeout' } };
      await look();
      expect(meaningOf('hardware_filesystems')).not.toContain('not mounted');
    }
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
    const sent = messagesSent();
    await show(mounted(3));
    expect(messagesSent()).toBe(sent);
    await show(mounted(30));
    expect(messagesSent()).toBe(sent + 1);
  });

  it('tells a pool with a better state and far more errors', async () => {
    await show(pool(5, 'DEGRADED'));
    const sent = messagesSent();
    await show(pool(500, 'ONLINE'));
    expect(messagesSent()).toBe(sent + 1);
  });

  it('tells of errors once when the filesystem is unmounted, repaired and mounted again', async () => {
    await show({ 'kernel.messages': [errorOn('sdb1')], ...mounted(3) });
    const told = everythingTold();
    await show(unmounted);
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
    expect(meaningOf('hardware_filesystems')).toContain('sdb1 is not mounted now.');
    await look();
    await show(mounted(3));
    await show(unmounted);
    // After fsck only the message is left.
    await show(mounted(0));
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
    expect(everythingTold()).toBe(told);
    const sent = messagesSent();
    await show(mounted(1));
    expect(messagesSent()).toBe(sent + 1);
  });

  it('tells of the errors once when the counter could not be read for one look', async () => {
    await show({ 'kernel.messages': [errorOn('sdb1')], ...mounted(3) });
    const told = everythingTold();
    audit.sections.kernel = {
      ...audit.sections.kernel,
      filesystem_errors: { status: 'partial', value: [], problems: ['/data: no answer'] } as never,
    };
    await look();
    await show(mounted(3));
    expect(everythingTold()).toBe(told);
  });

  it('names the place of a filesystem that had its first error just before it was unmounted', async () => {
    await show(mounted(0));
    await show({ 'kernel.messages': [errorOn('sdb1')], ...unmounted });
    expect(findings().filesystems).toEqual(['critical: Errors on /data']);
  });
});

describe('the end of what cannot be read any more', () => {
  const gone = { status: 'unknown', reason: 'not installed' };
  it.each([
    ['memory_errors', 'hardware_memory', { corrected: 0, uncorrected: 3 }],
    ['temperatures', 'hardware_temperature', [{ chip: 'coretemp', label: 'x', degrees: 99, high: 80, critical: 90 }]],
  ] as const)('is no repair: %s', async (source, key, value) => {
    change('kernel.messages', []);
    change(`kernel.${source}`, value);
    await look();
    audit.sections.kernel = { ...audit.sections.kernel, [source]: gone };
    for (const days of [89, 2, 90]) {
      laterBy(days * 24 * hour);
      await look();
      expect(findings()[key.replace('hardware_', '')]).toHaveLength(1);
    }
    expect(everythingTold()).not.toMatch(/As expected again|No longer checked/);
    accept(key);
    await look();
    expect(findings()[key.replace('hardware_', '')]).toBe('ok');
  });

  const message = (kind: string, subject: string) => ({
    kind,
    subject,
    count: 5,
    first_at: '2027-01-01T03:59:00Z',
    last_at: '2027-01-01T03:59:00Z',
    last_message: 'x',
  });

  it('is no repair for the messages of the kernel', async () => {
    const mount = { mount_point: '/data', type: 'ext4', device: 'sdc1', wanted_read_only: false, is_read_only: false };
    change('kernel.mounts', [{ ...mount, is_stopped: false }]);
    change('kernel.filesystem_errors', []);
    change('kernel.messages', [
      message('disk_error', 'sdb'),
      message('filesystem_stopped', 'sdc1'),
      message('filesystem_error', 'sdc1'),
      message('hardware_uncorrected', 'processor'),
    ]);
    await look();
    const expected = {
      disk_errors: ['critical: Repeated errors on sdb'],
      read_only: ['critical: /data became read-only'],
      filesystems: ['critical: Errors on /data'],
      memory: ['critical: Errors of the processor that could not be corrected'],
    };
    expect(findings()).toMatchObject(expected);
    const { log } = audit.sections.kernel ?? {};
    audit.sections.kernel = { ...audit.sections.kernel, log: gone };
    for (let days = 0; days < 200; days += 7) {
      await look();
      expect(findings()).toMatchObject(expected);
      laterBy(7 * 24 * hour);
    }
    expect(everythingTold()).not.toMatch(/As expected again|No longer checked/);
    accept('hardware_disk_errors');
    await look();
    expect(findings()).not.toHaveProperty('disk_errors');
    audit.sections.kernel = { ...audit.sections.kernel, ...(log && { log }) };
    change('kernel.messages', []);
    await look();
    expect(findings()).toMatchObject({ disk_errors: 'ok', filesystems: 'ok', memory: 'ok' });
  });
});

describe('the messages of the kernel over several looks', () => {
  let position: number;
  const cursorOf = (number: number) => `s=00;i=${number};t=1`;
  const iso = (time: number) => new Date(time).toISOString();
  const message = (kind: string, subject: string, count = 1, firstAt = Date.now() - 60_000, lastAt = firstAt) => ({
    kind,
    subject,
    count,
    first_at: iso(firstAt),
    last_at: iso(lastAt),
    last_message: 'example',
  });
  /** A look that goes on after the last one, an hour later. */
  const goOn = async (messages: object[] = [], part: object = {}) => {
    laterBy(hour);
    position += 1;
    change('kernel.log', [
      lookAtMessages(messages, {
        after: cursorOf(position - 1),
        cursor: cursorOf(position),
        since: iso(Date.now() - hour),
        first_at: iso(Date.now() - hour),
        ...part,
      }),
    ]);
    await look();
  };
  const actualOf = (key = 'hardware_disk_errors') =>
    database.select().from(checkResult).where(eq(checkResult.checkKey, key)).get()?.actual;
  beforeEach(async () => {
    position = 1;
    change('kernel.log', [lookAtMessages([], { cursor: cursorOf(1) })]);
    change('kernel.mounts', []);
    await look();
  });

  it('asks the machine for what comes after the last one', async () => {
    await goOn();
    await goOn();
    answer();
    await checkKernel(reading());
    expect(readFileSync(join(fakes, 'input'), 'utf8')).toContain(`--section kernel --kernel-after '${cursorOf(3)}'`);
  });

  it('counts nothing twice when the same answer comes again, and nothing when its look was overtaken', async () => {
    await goOn([message('disk_error', 'sdb', 2)]);
    await look();
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 2 times');
    change('kernel.log', [
      lookAtMessages([message('disk_error', 'sdb', 9)], {
        after: cursorOf(1),
        cursor: 's=00;i=77;t=1',
        since: '2026-12-31T00:00:00Z',
      }),
    ]);
    await look();
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 2 times');
  });

  it('does not compare its own clock with that of the machine', async () => {
    const behind = 50 * 60 * 1000;
    await goOn([message('disk_error', 'sdb')], { until: iso(Date.now() + hour - behind) });
    await goOn([], { since: iso(Date.now() + hour - 3 * behind) });
    expect(findings().disk_errors).toEqual(['warning: An error on sdb']);
    expect(actualOf()).toMatchObject({ problem: null, notChecked: null });
  });

  it('keeps the count until 7 days after the last message', async () => {
    const now = Date.now();
    change('kernel.log', [
      lookAtMessages([message('disk_error', 'sda', 50, now - 167 * hour, now - 5 * 60_000)], { cursor: cursorOf(9) }),
    ]);
    await look();
    position = 9;
    for (let count = 0; count < 5; count += 1) await goOn();
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sda']);
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 50 times');
    laterBy(7 * 24 * hour);
    await goOn();
    expect(findings().disk_errors).toBe('ok');
  });

  it('adds up what single looks found, and forgets each in time', async () => {
    for (let count = 0; count < 24; count += 1) await goOn(count % 6 === 0 ? [message('disk_reset', 'sdb')] : []);
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 4 times');
    laterBy(6.9 * 24 * hour);
    await goOn([message('disk_reset', 'sdb')]);
    // Those of the first day are forgotten together, at its end.
    expect(findings().disk_errors).toBe('ok');
  });

  it('ends "became read-only" when the filesystem was mounted again, by its message or by its mount', async () => {
    const mount = { mount_point: '/data', type: 'ext4', device: 'sdb1', wanted_read_only: false, is_stopped: false };
    change('kernel.mounts', [{ ...mount, is_read_only: false }]);
    await goOn([message('filesystem_stopped', 'sdb1')]);
    // However long it takes.
    laterBy(9 * 24 * hour);
    await goOn();
    expect(findings().read_only).toEqual(['critical: /data became read-only']);
    await goOn([], { mounted: ['sdb1'] });
    expect(findings().read_only).toBe('ok');
    change('kernel.mounts', [{ ...mount, is_read_only: true }]);
    await goOn([message('filesystem_stopped', 'sdb1')]);
    expect(findings().read_only).toEqual(['critical: /data became read-only']);
    // Without the journal, the mount alone shows it.
    change('kernel.mounts', [{ ...mount, is_read_only: false }]);
    audit.sections.kernel = { ...audit.sections.kernel, log: { status: 'unknown', reason: 'timed out' } };
    await look();
    expect(
      database.select().from(checkResult).where(eq(checkResult.checkKey, 'hardware_read_only')).get(),
    ).toMatchObject({
      differences: [],
      status: 'unknown',
    });
  });

  it('uses what was read before the journal failed', async () => {
    await goOn([message('disk_error', 'sda')], { is_behind: true });
    const { value } = audit.sections.kernel?.log ?? {};
    laterBy(hour);
    const next = [
      { ...(value as object[])[0], after: cursorOf(2), cursor: cursorOf(3), messages: [message('disk_error', 'sdc')] },
    ];
    audit.sections.kernel = {
      ...audit.sections.kernel,
      log: { status: 'partial', value: next, problems: ['journalctl ended with code 1: Bad message'] } as never,
    };
    await look();
    expect(findings().disk_errors).toEqual(['warning: An error on sdc', 'warning: An error on sda']);
    expect(actualOf()).toMatchObject({ problem: expect.stringContaining('Bad message') as string });
  });

  it('says what is not read when a machine always writes too many', async () => {
    const until = iso(Date.now() + 30 * 60_000);
    await goOn([], { is_behind: true, until });
    expect(findings().disk_errors).toBe('unknown');
    expect(actualOf()).toMatchObject({ notChecked: expect.stringContaining('have not been read yet') as string });
    for (let count = 0; count < 6; count += 1) await goOn([], { is_behind: true, until });
    expect(findings().disk_errors).toEqual(['warning: Some messages of the kernel were not read']);
    expect(meaningOf('hardware_disk_errors')).toContain('have not been read yet');
    const told = everythingTold();
    await goOn([message('disk_error', 'sdb', 3)], { is_behind: true, until });
    expect(findings().disk_errors).toContain('critical: Repeated errors on sdb');
    expect(everythingTold()).not.toBe(told);
    await goOn();
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sdb']);
    expect(actualOf()).toMatchObject({ problem: null, notChecked: null });
  });

  it('says for 7 days what was gone from the journal, and counts nothing twice after a new beginning', async () => {
    await goOn([message('disk_error', 'sdb', 4)]);
    const lostSince = iso(Date.now());
    await goOn([message('disk_error', 'sdc')], {
      after: null,
      lost_since: lostSince,
      oldest_at: iso(Date.now() + hour - 10 * 60_000),
      first_at: iso(Date.now() + hour - 10 * 60_000),
    });
    expect(findings().disk_errors).toEqual([
      'critical: Repeated errors on sdb',
      'warning: Some messages of the kernel were not read',
      'warning: An error on sdc',
    ]);
    expect(meaningOf('hardware_disk_errors')).toContain('were gone from the journal');
    // The journal still has all of it.
    await goOn(
      [message('disk_error', 'sdb', 4, Date.now() - hour), message('disk_error', 'sdc', 1, Date.now() - 1000)],
      {
        after: null,
        lost_since: iso(Date.now()),
        oldest_at: '2026-12-20T00:00:00Z',
        first_at: '2026-12-20T00:00:00Z',
      },
    );
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 4 times');
    expect(meaningOf('hardware_disk_errors')).toContain('Seen once');
    laterBy(7 * 24 * hour);
    await goOn();
    expect(findings().disk_errors).toBe('ok');
  });

  it('keeps a finding while a new beginning has not come to its messages again', async () => {
    const seenAt = Date.now();
    await goOn([message('disk_error', 'sdb', 4, seenAt)]);
    const told = everythingTold();
    const reaches = { oldest_at: '2026-12-20T00:00:00Z', first_at: '2026-12-20T00:00:00Z' };
    const anew = { after: null, lost_since: iso(Date.now()), ...reaches };
    await goOn([], { ...anew, is_behind: true, until: '2026-12-28T00:00:00Z' });
    await goOn([message('disk_error', 'sdb', 2, seenAt)], { is_behind: true, until: iso(seenAt) });
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sdb']);
    await goOn([message('disk_error', 'sdb', 2, seenAt + 1000)]);
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 4 times');
    expect(everythingTold()).toBe(told);
  });

  const unread = 'Some messages of the kernel were not read';

  it('says nothing about a quiet machine whose last message left the journal', async () => {
    const quiet = { after: null, lost_since: iso(Date.now() - 20 * 24 * hour) };
    // Nothing was written since the last look, or the journal still has all of it.
    const empty = { after: null, cursor: null, first_at: null };
    await goOn([], { ...quiet, ...empty, oldest_at: iso(Date.now() - 2 * hour) });
    await goOn([], { ...empty, oldest_at: iso(Date.now() - 2 * hour) });
    expect(findings().disk_errors).toBe('ok');
    position = 20;
    change('kernel.log', [lookAtMessages([], { cursor: cursorOf(position) })]);
    await look();
    await goOn([message('disk_error', 'sdb')], { ...quiet, oldest_at: iso(Date.now() - 24 * hour) });
    expect(findings().disk_errors).toEqual(['warning: An error on sdb']);
    // Now half an hour is gone.
    await goOn([], { ...quiet, oldest_at: iso(Date.now() + hour / 2) });
    expect(findings().disk_errors).toContain(`warning: ${unread}`);
  });

  it('notices what is gone also after a look that found no message at all', async () => {
    const empty = { after: null, cursor: null, first_at: null };
    await goOn([], { ...empty, oldest_at: iso(Date.now() - 2 * hour) });
    await goOn([], { ...empty, oldest_at: iso(Date.now() + hour / 2) });
    expect(findings().disk_errors).toEqual([`warning: ${unread}`]);
  });

  it('keeps an error of a disk beside any number of harmless kinds, and says when it cannot keep all', async () => {
    await goOn([message('disk_error', 'sda', 9)]);
    for (let round = 0; round < 7; round += 1) {
      const names = Array.from({ length: 99 }, (_, number) => `program-${round}-${number}`);
      await goOn(names.map((name) => message('out_of_memory_limit', name)));
    }
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sda']);
    expect(actualOf()).toMatchObject({ problem: null, notChecked: null });
    expect(actualOf('hardware_crashes')).toMatchObject({
      problem: expect.stringContaining('could not keep the oldest') as string,
    });
    expect(everythingTold()).not.toContain('As expected again. Found before: The kernel reports disk errors');
  });

  it('takes no other mount for the repair of a filesystem that stopped itself', async () => {
    const mount = { type: 'ext4', device: 'sdb1', is_stopped: false };
    const data = { ...mount, mount_point: '/data', wanted_read_only: false, is_read_only: false };
    for (const wanted of [true, null]) {
      const other = { ...mount, mount_point: '/srv/x', wanted_read_only: wanted, is_read_only: true };
      change('kernel.mounts', [data, other]);
      await goOn([message('filesystem_stopped', 'sdb1')]);
      change('kernel.mounts', [data]);
      await goOn();
      expect(findings().read_only).toContain('critical: /data became read-only');
      change('kernel.mounts', [data, other]);
      await goOn();
      change('kernel.mounts', [data, { ...other, is_read_only: false }]);
      await goOn();
      expect(findings().read_only).toContain('critical: /data became read-only');
    }
    const wanted = { ...mount, mount_point: '/srv/x', wanted_read_only: true, is_read_only: true };
    change('kernel.mounts', [{ ...data, is_read_only: true }, wanted]);
    await goOn();
    change('kernel.mounts', [data, wanted]);
    await goOn();
    expect(findings().read_only).toBe('ok');
  });

  it('counts a look that failed as behind, also the first one', async () => {
    const fail = async () => {
      laterBy(hour);
      const log = { status: 'unknown', reason: 'command failed', detail: 'journalctl ended with code 1: Bad message' };
      audit.sections.kernel = { ...audit.sections.kernel, log };
      await look();
    };
    await fail();
    expect(findings().disk_errors).toBe('unknown');
    for (let count = 0; count < 6; count += 1) await fail();
    expect(findings().disk_errors).toEqual([`warning: ${unread}`]);
    await goOn();
    expect(findings().disk_errors).toBe('ok');
    database.delete(snapshot).run();
    for (let count = 0; count < 7; count += 1) await fail();
    expect(findings().disk_errors).toEqual([`warning: ${unread}`]);
    // The journal of a new machine begins later than a week ago, so nothing is gone.
    change('kernel.log', [lookAtMessages([], { oldest_at: iso(Date.now() - 2 * 24 * hour) })]);
    await look();
    expect(findings().disk_errors).toBe('ok');
  });

  it('says what is damaged in the journal, and reads on behind it', async () => {
    await goOn([message('disk_error', 'sdb', 4)], {
      gaps: [{ since: iso(Date.now()), until: iso(Date.now() + 60_000) }],
    });
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sdb', `warning: ${unread}`]);
    // A new beginning does not read what is in the gap, so it does not count it again.
    await goOn([], {
      after: null,
      first_at: '2026-12-20T00:00:00Z',
      gaps: [{ since: iso(Date.now() - 2 * hour), until: iso(Date.now()) }],
    });
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 4 times');
  });

  it.each(['a=1', `s=1;t=${'f'.repeat(200)}`])('never keeps the position %s', async (cursor) => {
    await goOn([], { cursor });
    expect(actualOf()).toMatchObject({ problem: expect.stringContaining('unexpected answer') as string });
    const { payload } = database.select().from(snapshot).get() ?? {};
    const saved = payload as { kernelLog: object };
    database
      .update(snapshot)
      .set({ payload: { ...saved, kernelLog: { ...saved.kernelLog, cursor } } })
      .run();
    answer();
    await checkKernel(reading());
    expect(readFileSync(join(fakes, 'input'), 'utf8').includes('--section kernel --kernel-after')).toBe(false);
    change('kernel.messages', [message('disk_error', 'sdb')]);
    await look();
    expect(findings().disk_errors).toContain('warning: An error on sdb');
  });

  it('leaves out an answer that was overtaken by another first look', async () => {
    database.delete(snapshot).run();
    change('kernel.log', [lookAtMessages([], { cursor: cursorOf(50) })]);
    answer();
    // It waits until the other one is saved.
    const script = readFileSync(join(fakes, 'ssh'), 'utf8');
    const old = join(fakes, 'old.json');
    writeFileSync(old, readFileSync(join(fakes, 'audit.json')));
    writeFileSync(
      join(fakes, 'ssh'),
      `#!/bin/sh\n{ cat > /dev/null; touch "${fakes}/asked"; until [ -e "${fakes}/go" ]; do sleep 0.05; done; cat "${old}"; exit; }\n`,
    );
    const first = checkKernel(reading());
    await vi.waitFor(() => expect(existsSync(join(fakes, 'asked'))).toBe(true), 5000);
    writeFileSync(join(fakes, 'ssh'), script);
    change('kernel.log', [lookAtMessages([message('disk_error', 'sda', 5)], { cursor: cursorOf(51) })]);
    answer();
    await checkKernel(reading());
    const told = everythingTold();
    writeFileSync(join(fakes, 'go'), '');
    await first;
    expect(findings().disk_errors).toEqual(['critical: Repeated errors on sda']);
    expect(everythingTold()).toBe(told);
    await checkKernel(reading());
    expect(readFileSync(join(fakes, 'input'), 'utf8')).toContain(cursorOf(51));
  });

  it('joins the times that were lost, and shows only the first ones', async () => {
    for (let count = 0; count < 100; count += 1) {
      const isJoined = count < 50;
      await goOn([], {
        after: null,
        lost_since: iso(Date.now()),
        oldest_at: iso(Date.now() + (isJoined ? hour : hour / 2)),
      });
    }
    const text = meaningOf('hardware_disk_errors') ?? '';
    expect(text).toContain('more times until');
    expect(text.length).toBeLessThan(700);
    expect(JSON.stringify(actualOf()).length).toBeLessThan(1000);
  });

  it('takes from the central machine each look that it does not know yet', async () => {
    const looks = [2, 3, 4].map((number) =>
      lookAtMessages([message('disk_error', 'sdb')], {
        after: cursorOf(number - 1),
        cursor: cursorOf(number),
        since: iso(Date.now()),
      }),
    );
    change('kernel.log', looks.slice(0, 1));
    await look();
    change('kernel.log', looks);
    await look();
    await look();
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 3 times');
    // The same result again, from a journal that was emptied.
    laterBy(hour);
    change('kernel.log', [
      ...looks,
      lookAtMessages([], { cursor: null, lost_since: iso(Date.now() - 1000), oldest_at: null, first_at: null }),
    ]);
    await look();
    await look();
    expect(meaningOf('hardware_disk_errors')).toContain('Seen 3 times');
    expect(meaningOf('hardware_disk_errors')).toContain('were gone from the journal');
    change('kernel.log', [lookAtMessages([], { cursor: cursorOf(4) })]);
    await look();
    laterBy(hour);
    change('kernel.log', [lookAtMessages([], { after: cursorOf(8), cursor: cursorOf(9), since: iso(Date.now()) })]);
    await look();
    expect(meaningOf('hardware_disk_errors')).toContain('were gone from the journal');
  });
});

describe('the central machine and old programs', () => {
  it('reads the file of the central machine, and says when its program is too old', async () => {
    const directory = createTemporaryDirectory();
    settings = { ...settings, FLEET_AUDIT_DIRECTORY: directory };
    database.update(machine).set({ isCentral: true }).run();
    audit.generated_at = new Date().toISOString();
    writeFileSync(join(directory, 'latest.json'), JSON.stringify(audit));
    expect(await look(null)).toEqual([]);
    expect(findings().raid).toEqual(['critical: md0 (raid5) is not complete, 2 of 3 disks work']);
    const { kernel: _, health: __, ...sections } = audit.sections;
    writeFileSync(join(directory, 'latest.json'), JSON.stringify({ ...audit, sections }));
    expect(await look(null)).toEqual([
      { skipped: expect.stringContaining('too old') as string },
      { skipped: expect.stringContaining('too old') as string },
    ]);
  });

  it('says on the tab why the last look was left out, and not that the provider manages the hardware', () => {
    database.update(machine).set({ virtualization: 'kvm' }).run();
    const row = { machineId, taskKey: 'hardware_check', dueAt: new Date(), startedAt: new Date() };
    database
      .insert(scheduleRun)
      .values({ ...row, finishedAt: new Date(), result: 'skipped', skipReason: 'The fleet-audit is too old' })
      .run();
    expect(describeHardware(database, machineId)).toMatchObject({
      owner: null,
      skipReason: 'The fleet-audit is too old',
    });
    laterBy(hour);
    database
      .insert(scheduleRun)
      .values({ ...row, finishedAt: new Date(), result: 'succeeded' })
      .run();
    expect(describeHardware(database, machineId)?.skipReason).toBeNull();
  });

  it('asks for both looks', () => {
    expect(readHardwareNow(database, { machineId, actor: 'alex' })).toMatchObject({ ok: true });
    expect(
      database
        .select()
        .from(taskRequest)
        .all()
        .map(({ taskKey }) => taskKey)
        .sort(),
    ).toEqual(['hardware_check', 'kernel_check']);
    expect(describeHardware(database, machineId)?.isReading).toBe(true);
  });
});

describe('self-tests', () => {
  /** One disk that can be tested now. */
  const makeTestable = (changes: Record<string, unknown> = {}) => {
    audit = structuredClone(failing);
    const disk = entryIn('health.disks', 'sdb');
    change('health.disks', [{ ...disk, ...changes }]);
  };
  const plan = () => {
    const parsed = parseAudit(audit);
    return parsed && planSelfTest(parsed);
  };
  const wasStarted = () => existsSync(join(fakes, 'test'));
  beforeEach(() => makeTestable());

  it('starts the test and logs out', async () => {
    answer();
    expect(await testDisksShort(reading())).toBeUndefined();
    const script = readFileSync(join(fakes, 'test'), 'utf8');
    expect(script).toContain(`short '[{"device":"/dev/sdb","type":null}]'`);
    answer(audit, 'state=busy');
    expect(await testDisksShort(reading())).toMatchObject({
      skipped: expect.stringContaining('still being tested') as string,
    });
    answer(audit, 'failed');
    await expect(testDisksShort(reading())).rejects.toThrow('atlas: ');
  });

  it('starts none on the central machine and none where Fleet only watches', async () => {
    answer();
    database.update(machine).set({ manageLevel: 'monitor' }).run();
    expect(await testDisksShort(reading())).toMatchObject({ skipped: expect.any(String) as string });
    database.update(machine).set({ manageLevel: 'manage', isCentral: true }).run();
    expect(await testDisksShort(reading())).toMatchObject({ skipped: expect.any(String) as string });
    expect(existsSync(join(fakes, 'input'))).toBe(false);
    settings = { ...settings, FLEET_AUDIT_DIRECTORY: fakes };
    writeFileSync(join(fakes, 'latest.json'), JSON.stringify({ ...audit, generated_at: new Date().toISOString() }));
    await checkHardware(reading());
    expect(describeHardware(database, machineId)?.testCommands).toEqual(['sudo smartctl -t short /dev/sdb']);
  });

  it('starts none while a test runs or an array is rebuilt', async () => {
    const array = entryIn('health.arrays', 'md0');
    change('health.arrays', [{ ...array, work: 'recovery', work_percent: 3 }]);
    expect(plan()).toMatchObject({ skipped: expect.stringContaining('array') as string });
    answer();
    expect(await testDisksShort(reading())).toMatchObject({ skipped: expect.any(String) as string });
    expect(wasStarted()).toBe(false);
    change('health.arrays', []);
    change('health.scrubs', [{ name: 'tank', type: 'zfs', state: 'rebuilding', finished_at: null, errors: null }]);
    expect(plan()).toMatchObject({ skipped: expect.stringContaining('pool') as string });
    audit = structuredClone(failing);
    expect(plan()).toMatchObject({ skipped: expect.stringContaining('already running') as string });
    audit.sections.health = { ...audit.sections.health, arrays: { status: 'unknown', reason: 'timed out' } };
    expect(plan()).toMatchObject({ skipped: expect.stringContaining('does not report') as string });
  });

  it.each([
    { device: `/dev/sdb'; reboot; '` },
    { device: '/dev/sdb\n/dev/sdc' },
    { device: '-X' },
    { device: '/dev/$HOME' },
    { device: '/dev/../etc/passwd' },
    { device_type: 'megaraid,0 -X' },
    { device_type: '$(reboot)' },
  ])('puts no name into a command that could mean something else: %j', (changes) => {
    makeTestable(changes);
    expect(plan()).toMatchObject({ skipped: expect.any(String) as string });
  });

  it('wakes no disk and puts no load on one that fails', () => {
    makeTestable({ state: 'asleep', health: null });
    expect(plan()).toMatchObject({ skipped: expect.any(String) as string });
    const sdb = listIn('health.disks');
    audit = structuredClone(failing);
    const sda = entryIn('health.disks', 'sda');
    change('health.disks', [
      { ...sda, health: { ...sda.health, self_test: { ...sda.health.self_test, is_running: false } } },
      ...sdb,
    ]);
    expect(plan()).toMatchObject({ skipped: expect.any(String) as string });
  });

  it('is a program that Python understands, and that never stops a test', () => {
    const script = startScript('long', [{ device: '/dev/bus/0', device_type: 'megaraid,8' }]);
    const program = /<< 'END_OF_PROGRAM'\n(.*?)\nEND_OF_PROGRAM/s.exec(script)?.[1] ?? '';
    expect(program).toContain('smartctl');
    // systemd replaces what follows a dollar sign.
    expect(program).not.toContain('$');
    expect(program).not.toMatch(/"-X"|force|--abort/);
    execFileSync('python3', ['-IBc', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: program });
    execFileSync('sh', ['-n'], { input: script });
  });
});
