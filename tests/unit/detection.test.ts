import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, machine, machineAddress, systemDetails } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { describeAudit } from '../../src/server/detection/describeAudit';
import { lookUpNewAddresses, refreshReverseNames } from '../../src/server/detection/refreshReverseNames';
import { addAddress, labelAddress, makeAddressPrimary, removeAddress } from '../../src/server/machines/addresses';
import { createDatabase, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const day = 86_400_000;
// In the past, because a moment in the future is replaced by the present one.
const start = new Date('2026-06-01T12:00:00Z');
const daysLater = (days: number) => new Date(start.getTime() + days * day);

interface ExampleAudit {
  schema_version: number;
  sections: Record<string, Record<string, { status: string; reason?: string; value?: unknown }>>;
}
// Recorded on real machines, with example addresses in place of the real ones.
const recorded = (system: string) =>
  JSON.parse(readFileSync(`tests/recorded/fleetAudit/${system}.json`, 'utf8')) as ExampleAudit;
interface ExampleDisk {
  name: string;
  size_bytes: number;
}
const known = (value: unknown) => ({ status: 'known', value });

function auditWith(changes: ExampleAudit['sections']): ExampleAudit {
  const audit = recorded('ubuntu-24.04');
  for (const [section, checks] of Object.entries(changes)) {
    audit.sections[section] = { ...audit.sections[section], ...checks };
  }
  return audit;
}
const found = (address: string, scope = 'public', networkInterface = 'eth0') => ({
  address,
  family: address.includes(':') ? 'ipv6' : 'ipv4',
  interface: networkInterface,
  prefix_length: address.includes(':') ? 64 : 24,
  scope,
});
const auditWithAddresses = (...addresses: ReturnType<typeof found>[]) =>
  auditWith({ network: { addresses: known(addresses), outgoing: known({ ipv4: null, ipv6: null }) } });

describe('describeAudit', () => {
  it.each([
    ['debian-13', 'Debian GNU/Linux 13 (trixie)', '6.12.122+deb13-amd64', ['/', '/boot/efi']],
    ['ubuntu-24.04', 'Ubuntu 24.04.5 LTS', '6.8.0-163-generic', ['/', '/boot', '/boot/efi']],
    ['ubuntu-26.04', 'Ubuntu 26.04.1 LTS', '7.0.0-56-generic', ['/', '/boot', '/boot/efi']],
  ])('reads every spec and address of %s', (system, os, kernel, mounts) => {
    const detection = describeAudit(recorded(system));
    expect(detection).toMatchObject({
      specs: {
        os,
        arch: 'x86_64',
        virtualization: 'kvm',
        threads: 2,
        cpuModel: 'DO-Regular',
        cpuGhz: null,
        disks: [{ device: 'vda', sizeGb: 80, type: 'virtual', mounts, raidMembership: null, serial: null }],
      },
      // Recorded before fleet-audit reported partitions. The page then shows the short form.
      disks: null,
      sections: {
        system: { hostname: { value: 'atlas' }, kernel: { value: kernel } },
        hardware: { sockets: { value: 1 }, cores: { value: 2 }, threads: { value: 2 }, swapMb: { value: 0 } },
      },
      unread: [],
    });
    expect(detection?.specs.ramMb).toBeGreaterThan(3800);
    expect(detection?.specs.diskTotalGb).toBeGreaterThan(70);
    expect(
      detection?.addresses?.found.map(({ address, scope, isOutgoing, evidence }) => [
        address,
        scope,
        isOutgoing,
        evidence,
      ]),
    ).toEqual([
      ['192.0.2.10', 'public', true, null],
      ['2001:db8::10', 'public', true, null],
      ['10.10.0.5', 'private', false, 'cloud_init_anchor'],
      ['10.20.0.2', 'private', false, 'cloud_init_private'],
    ]);
  });

  it('concludes only what the network shows when the provider says nothing', () => {
    const evidenceOn = (virtualization: string, isRead = true) =>
      describeAudit(
        auditWith({
          system: {
            virtualization: isRead ? known({ type: virtualization }) : { status: 'unknown', reason: 'timed out' },
          },
          network: { cloud_init: { status: 'unknown', reason: 'not installed' } },
        }),
      )?.addresses?.found.flatMap(({ scope, evidence }) => (scope === 'private' ? [evidence] : []));
    expect(evidenceOn('kvm')).toEqual(['shared_interface', 'separate_interface']);
    expect(evidenceOn('none')).toEqual(['shared_interface', null]);
    expect(evidenceOn('kvm', false)).toEqual(['shared_interface', null]);
    const unread = { system: { virtualization: { status: 'unknown', reason: 'timed out' } } };
    expect(describeAudit(auditWith(unread))?.specs).not.toHaveProperty('disks');
  });

  it('tells the kinds of disk apart only on a physical machine', () => {
    const disk = (name: string, rotational: boolean, arrays: string[] = []) => ({
      name,
      size_bytes: 2_000_398_934_016,
      rotational,
      mount_points: [],
      arrays,
    });
    const audit = auditWith({
      system: { virtualization: known({ type: 'none' }) },
      hardware: {
        disks: known([disk('nvme0n1', false, ['md0 (raid1)']), disk('sda', false), disk('sdb', true)]),
        processor: known({ model: null, maximum_megahertz: 4712.89, sockets: 1, cores: 8, threads: 16 }),
      },
    });
    expect(describeAudit(audit)?.specs).toMatchObject({
      virtualization: 'bare_metal',
      cpuModel: null,
      cpuGhz: 4.71,
      disks: [
        { device: 'nvme0n1', sizeGb: 1863, type: 'nvme', raidMembership: 'md0 (raid1)' },
        { device: 'sda', type: 'ssd', raidMembership: null },
        { device: 'sdb', type: 'hdd' },
      ],
    });
  });

  it('leaves out what could not be read, and keeps the rest', () => {
    const audit = auditWith({
      system: { kernel: { status: 'unknown', reason: 'command failed' } },
      hardware: { memory: known('much'), filesystems: { status: 'partial', value: [{ size_bytes: 1 }] } },
    });
    const detection = describeAudit(audit);
    expect(detection?.specs).toMatchObject({ threads: 2, os: 'Ubuntu 24.04.5 LTS' });
    for (const missing of ['ramMb', 'arch', 'diskTotalGb']) expect(detection?.specs).not.toHaveProperty(missing);
    expect(detection?.sections).toMatchObject({
      system: { hostname: { value: 'atlas' }, kernel: { reason: 'command failed' } },
      hardware: { threads: { value: 2 }, ramMb: { reason: 'unexpected answer' } },
    });
    expect(detection?.unread).toEqual(['system.kernel: command failed', 'hardware.memory: unexpected answer']);
  });

  it('reads the disks, what is on them and what is made of several', () => {
    const detection = describeAudit(recorded('disks-zfs-mirror'));
    expect(detection?.unread).toEqual([]);
    expect(detection?.specs.disks).toMatchObject([
      { device: 'nvme0n1', type: 'nvme', raidMembership: 'rpool (zfs)', serial: 'EXAMPLE-NVME-0001' },
      { device: 'nvme1n1', type: 'nvme', raidMembership: 'rpool (zfs)' },
      { device: 'sda', type: 'ssd', raidMembership: null },
    ]);
    expect(detection?.disks?.disks[0]).toMatchObject({
      model: 'Example NVMe 1TB',
      transport: 'nvme',
      volumes: [{ typeName: 'BIOS boot' }, { filesystemType: 'vfat' }, { group: 'zfs:rpool' }],
    });
    expect(detection?.disks?.groups.map(({ id, level, expectedMembers }) => [id, level, expectedMembers])).toEqual([
      ['zfs:rpool', 'mirror', 2],
      ['lvm:backup', null, 1],
    ]);
    expect(detection?.filesystems?.filesystems.map(({ mounts, isReadOnly }) => [mounts[0], isReadOnly])).toEqual([
      ['/', false],
      ['/mnt/backup', false],
      ['/mnt/old-files', true],
    ]);
  });

  it('refuses what is not from a fleet-audit that it knows', () => {
    for (const audit of [null, 'text', {}, { ...recorded('debian-13'), schema_version: 2 }]) {
      expect(describeAudit(audit)).toBeNull();
    }
  });
});

describe('applyDetection', () => {
  let database: Database;
  let machineId: string;

  beforeEach(async () => {
    database = await createDatabase();
    machineId = prepareMachines(database).addMachine().id;
  });

  const apply = (audit: unknown, seenAt = start) => {
    const result = applyDetection(database, { machineId, audit, seenAt });
    if (!result.ok) throw new Error(result.problem);
    return result;
  };
  const readMachine = () => database.select().from(machine).where(eq(machine.id, machineId)).get();
  const addresses = () => database.select().from(machineAddress).where(eq(machineAddress.machineId, machineId)).all();
  const addressOf = (address: string) => {
    const row = addresses().find((candidate) => candidate.address === address);
    if (!row) throw new Error(`No address ${address}`);
    return row;
  };
  const primaries = () =>
    addresses()
      .filter(({ isPrimary }) => isPrimary)
      .map(({ address }) => address)
      .sort();
  const enter = (address: string, label: string | null = null) => {
    const origin = { actor, detectedLocation: null, detectedLocationSource: null };
    expect(addAddress(database, { machineId, address, label }, origin)).toMatchObject({ ok: true });
  };
  const detectionEvents = () => database.select().from(event).where(eq(event.type, 'machine_detected')).all();

  it('fills a new machine without anything typed, and without an event', () => {
    const before = readMachine();
    expect(apply(recorded('ubuntu-24.04'))).toEqual({
      ok: true,
      changes: [],
      problems: [],
      foreignAddresses: [],
      areAddressesRead: true,
    });
    expect(readMachine()).toMatchObject({
      os: 'Ubuntu 24.04.5 LTS',
      threads: 2,
      specsSource: 'detected',
      specsDetectedAt: start,
      // A form that the owner has open can still be saved.
      updatedAt: before?.updatedAt,
    });
    expect(primaries()).toEqual(['10.20.0.2', '192.0.2.10', '2001:db8::10']);
    expect(addressOf('10.10.0.5')).toMatchObject({ source: 'detected', interface: 'eth0', prefix: 16 });
    expect(detectionEvents()).toEqual([]);
  });

  it('records what changed once, and ignores a few megabytes', () => {
    apply(recorded('ubuntu-24.04'));
    const memory = (kilobytes: number) =>
      auditWith({ hardware: { memory: known({ total_kilobytes: kilobytes, swap_kilobytes: 0 }) } });
    expect(apply(memory(4_020_000), daysLater(1)).changes).toEqual([]);
    expect(apply(memory(8_040_000), daysLater(2)).changes).toEqual(['RAM: 3.8 GB → 7.7 GB']);
    expect(apply(memory(8_040_000), daysLater(3)).changes).toEqual([]);
    // Many small steps add up.
    const steps = [7_920_000, 7_800_000, 7_680_000].map((size) => apply(memory(size), daysLater(4)).changes.length);
    expect(steps).toEqual([0, 1, 0]);
    expect(detectionEvents()[0]).toMatchObject({ machineId, message: 'RAM: 3.8 GB → 7.7 GB', actor: 'fleet' });
    expect(detectionEvents()).toHaveLength(2);
  });

  /** The mirror, with changes to its disks. */
  const withDisks = (change: (disks: ExampleDisk[]) => void) => {
    const audit = recorded('disks-zfs-mirror');
    change(audit.sections.hardware?.disks?.value as ExampleDisk[]);
    return audit;
  };

  it('records each change of the disks as a line of its own, without a serial number', () => {
    apply(recorded('disks-zfs-mirror'));
    const { changes } = apply(
      withDisks((disks) => {
        const [first, second, last] = disks;
        if (!first || !second || !last) throw new Error('The recorded machine has three disks');
        // The two NVMe disks changed names, one of them is another disk now, and the last one grew.
        Object.assign(first, { name: 'nvme1n1' });
        Object.assign(second, { name: 'nvme0n1', serial: 'EXAMPLE-NVME-0009', arrays: [] });
        last.size_bytes *= 2;
      }),
      daysLater(1),
    );
    expect(changes).toEqual([
      'Disk removed: nvme1n1 932 GB NVMe, part of rpool (zfs)',
      'New disk: nvme0n1 932 GB NVMe',
      'Disk sda: 447 GB → 894 GB',
    ]);
    const { changes: left } = apply(
      withDisks((disks) => {
        disks.splice(1, 1);
        Object.assign(disks[0] ?? {}, { arrays: [] });
      }),
      daysLater(2),
    );
    expect(left).toEqual([
      'Disk removed: nvme0n1 932 GB NVMe',
      'Disk nvme0n1: part of rpool (zfs) → on its own',
      'Disk sda: 894 GB → 447 GB',
    ]);
    for (const { message } of detectionEvents()) expect(message).not.toContain('EXAMPLE');
  });

  it('finds a disk again whose serial number was not known before', () => {
    apply(recorded('disks-zfs-mirror'));
    const disks = (readMachine()?.disks ?? []).map((disk) => ({ ...disk, serial: undefined }));
    database.update(machine).set({ disks }).run();
    expect(apply(recorded('disks-zfs-mirror'), daysLater(1)).changes).toEqual([]);
    expect(readMachine()?.disks?.[0]?.serial).toBe('EXAMPLE-NVME-0001');
  });

  it('makes no new version for used space, and shows the latest', () => {
    apply(recorded('disks-virtual-disk'));
    const later = recorded('disks-virtual-disk');
    const [filesystem] = (later.sections.hardware?.filesystems?.value ?? []) as { used_bytes: number }[];
    if (!filesystem) throw new Error('The recorded machine has filesystems');
    filesystem.used_bytes = 1;
    apply(later, daysLater(1));
    const versions = () => database.select().from(systemDetails).where(eq(systemDetails.section, 'filesystems')).all();
    expect(versions()).toHaveLength(1);
    expect(versions()[0]).toMatchObject({ data: { filesystems: [{ space: { usedBytes: 1 } }, {}, {}] } });
    Object.assign(filesystem, { read_only: true });
    apply(later, daysLater(2));
    expect(versions()).toHaveLength(2);
  });

  it('keeps older versions of the system, and only when something changed', () => {
    apply(recorded('ubuntu-24.04'));
    apply(recorded('ubuntu-24.04'), daysLater(1));
    apply(recorded('ubuntu-26.04'), daysLater(2));
    // The same answer again, for example after an update of Fleet that takes more from it.
    apply(recorded('debian-13'), daysLater(2));
    const versions = database.select().from(systemDetails).where(eq(systemDetails.section, 'system')).all();
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ firstSeenAt: start, lastSeenAt: daysLater(1) });
    expect(versions[1]).toMatchObject({ firstSeenAt: daysLater(2), data: { kernel: '6.12.122+deb13-amd64' } });
  });

  it('keeps old values of what could not be read, and takes addresses from an older fleet-audit', () => {
    apply(recorded('ubuntu-24.04'));
    const { schema_version, sections } = recorded('ubuntu-24.04');
    const older = {
      schema_version,
      sections: {
        system: { hostname: sections.system?.hostname },
        network: { addresses: sections.network?.addresses },
      },
    };
    apply(older, daysLater(1));
    expect(readMachine()).toMatchObject({ threads: 2, specsDetectedAt: start });
    expect(addressOf('192.0.2.10').lastSeenAt).toEqual(daysLater(1));
  });

  it('never overwrites what the owner entered', () => {
    enter('192.0.2.11', 'Mail');
    enter('198.51.100.7', 'Translated by the provider');
    apply(auditWithAddresses(found('192.0.2.10'), found('192.0.2.11')));
    expect(addressOf('192.0.2.11')).toMatchObject({ label: 'Mail', isPrimary: true, source: 'detected' });
    // One that cannot be seen from inside is not missing.
    expect(addressOf('198.51.100.7')).toMatchObject({ status: 'active', source: 'entered', lastSeenAt: null });
    expect(removeAddress(database, addressOf('192.0.2.11').id, actor)).toMatchObject({ ok: false });
    makeAddressPrimary(database, addressOf('192.0.2.10').id, actor);
    labelAddress(database, addressOf('192.0.2.10').id, 'Client site', actor);
    apply(auditWithAddresses(found('192.0.2.10'), found('192.0.2.11')), daysLater(1));
    expect(primaries()).toEqual(['192.0.2.10']);
    expect(addressOf('192.0.2.10').label).toBe('Client site');
  });

  it('marks an address that disappeared, and moves the primary mark', () => {
    apply(auditWithAddresses(found('192.0.2.10'), found('192.0.2.11')));
    const { changes } = apply(auditWithAddresses(found('192.0.2.11')), daysLater(1));
    expect(changes).toEqual([
      '192.0.2.10 is no longer on the machine',
      'Primary Public IPv4 address: 192.0.2.10 → 192.0.2.11',
    ]);
    expect(addressOf('192.0.2.10')).toMatchObject({ status: 'missing', isPrimary: false, lastSeenAt: start });
    expect(apply(auditWithAddresses(found('192.0.2.11')), daysLater(2)).changes).toEqual([]);
    expect(apply(auditWithAddresses(found('192.0.2.10'), found('192.0.2.11')), daysLater(3)).changes).toEqual([
      '192.0.2.10 is on the machine again',
    ]);
    expect(primaries()).toEqual(['192.0.2.11']);
  });

  it.each([
    ['this fleet-audit, which leaves it out', []],
    ['an older one, which still reports it', [found('172.20.0.1', 'private', 'br-fleet-worker')]],
  ])('takes away the saved address of the bridge of Fleet itself with %s', (_, reportedBridge) => {
    apply(auditWithAddresses(found('192.0.2.10'), found('172.20.0.1', 'private', 'br-saved')));
    database
      .update(machineAddress)
      .set({ interface: 'br-fleet-worker' })
      .where(eq(machineAddress.address, '172.20.0.1'))
      .run();
    expect(addressOf('172.20.0.1').isPrimary).toBe(true);
    const own = [found('192.0.2.10'), found('10.0.0.5', 'private', 'vmbr0')];
    apply(auditWithAddresses(...own, ...reportedBridge), daysLater(1));
    expect(addresses().map(({ address }) => address)).toEqual(['10.0.0.5', '192.0.2.10']);
    expect(addresses().every(({ isPrimary }) => isPrimary)).toBe(true);
  });

  it('keeps a public address on a bridge of Docker, because the internet reaches it', () => {
    const audit = auditWithAddresses(found('192.0.2.10'), found('198.51.100.9', 'public', 'docker0'));
    apply(audit);
    labelAddress(database, addressOf('198.51.100.9').id, 'Shop', actor);
    apply(audit, daysLater(1));
    expect(addressOf('198.51.100.9')).toMatchObject({ status: 'active', label: 'Shop' });
  });

  it('keeps the mark of the only address, and marks nothing as missing after half an answer', () => {
    apply(auditWithAddresses(found('192.0.2.10')));
    apply(auditWithAddresses(), daysLater(1));
    expect(addressOf('192.0.2.10')).toMatchObject({ status: 'missing', isPrimary: true });
    apply(auditWithAddresses(found('192.0.2.10')), daysLater(2));
    for (const status of [
      { status: 'partial', value: [] },
      { status: 'unknown', reason: 'timed out' },
    ]) {
      apply(auditWith({ network: { addresses: status } }), daysLater(3));
      expect(addressOf('192.0.2.10').status).toBe('active');
    }
  });

  it('leaves a public address with the machine that has it', () => {
    const other = database.insert(machine).values({ kind: 'vps' }).returning().get();
    applyDetection(database, { machineId: other.id, audit: auditWithAddresses(found('192.0.2.10')) });
    const { problems } = apply(auditWithAddresses(found('192.0.2.10'), found('10.0.0.5', 'private')));
    expect(problems).toHaveLength(1);
    expect(addresses().map(({ address }) => address)).toEqual(['10.0.0.5']);
  });

  it('takes a public address over from a machine that was not seen with it for days', () => {
    const other = database.insert(machine).values({ kind: 'vps' }).returning().get();
    const audit = auditWithAddresses(found('192.0.2.10'));
    const both = auditWithAddresses(found('192.0.2.10'), found('192.0.2.11'));
    applyDetection(database, { machineId: other.id, audit: both, seenAt: start });
    apply(audit, daysLater(1));
    expect(addresses()).toEqual([]);
    expect(apply(audit, daysLater(3)).problems).toEqual([]);
    expect(addressOf('192.0.2.10')).toMatchObject({ status: 'active', isPrimary: true });
    const events = database.select().from(event).where(eq(event.machineId, other.id)).all();
    expect(events).toMatchObject([
      {
        message: '192.0.2.10 is on a machine without a name now\nPrimary Public IPv4 address: 192.0.2.10 → 192.0.2.11',
      },
    ]);
  });

  it('is not confused by a clock that is ahead', () => {
    apply(recorded('ubuntu-24.04'), new Date(Date.now() + 365 * day));
    expect(readMachine()?.specsDetectedAt?.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('keeps what the provider said when it cannot be read again', () => {
    apply(recorded('ubuntu-24.04'));
    apply(auditWith({ network: { cloud_init: { status: 'unknown', reason: 'unreadable' } } }), daysLater(1));
    expect(addressOf('10.10.0.5').evidence).toBe('cloud_init_anchor');
    apply(auditWith({ network: { cloud_init: { status: 'unknown', reason: 'not installed' } } }), daysLater(1));
    expect(addressOf('10.10.0.5').evidence).toBe('shared_interface');
  });

  it('gives a typed address the primary mark of one that is missing', () => {
    apply(auditWithAddresses(found('192.0.2.10')));
    apply(auditWithAddresses(), daysLater(1));
    enter('192.0.2.20');
    expect(primaries()).toEqual(['192.0.2.20']);
  });

  it('puts the private addresses of a machine at home in the home network', () => {
    database.update(machine).set({ hosting: 'home' }).run();
    enter('192.168.1.10');
    enter('192.168.1.11');
    apply(auditWithAddresses(found('192.168.1.10', 'private'), found('100.64.0.10', 'tailnet', 'tailscale0')));
    expect(
      addresses()
        .map(({ scope }) => scope)
        .sort(),
    ).toEqual(['lan', 'lan', 'tailnet']);
    expect(addressOf('192.168.1.10').evidence).toBeNull();
  });

  it('corrects the scope of a typed address, also of a primary one', () => {
    enter('100.64.0.10');
    apply(auditWithAddresses(found('10.0.0.5', 'private'), found('100.64.0.10', 'private')));
    expect(addressOf('100.64.0.10').scope).toBe('private');
    expect(primaries()).toHaveLength(1);
  });

  it('takes the full name on the tailnet, also when it is another one than in Fleet', () => {
    const named = (full_name: string) => auditWith({ tailscale: { name: known({ full_name }) } });
    database.update(machine).set({ name: 'atlas', tailnetName: 'atlas' }).run();
    expect(apply(named('atlas-1.example-tailnet.ts.net')).changes).toEqual([]);
    expect(readMachine()).toMatchObject({ name: 'atlas', tailnetName: 'atlas-1.example-tailnet.ts.net' });
    apply(auditWith({ tailscale: { name: { status: 'unknown', reason: 'MagicDNS is off' } } }), daysLater(1));
    apply(named('atlas; reboot'), daysLater(1));
    expect(readMachine()?.tailnetName).toBe('atlas-1.example-tailnet.ts.net');
    expect(apply(named('atlas.example-tailnet.ts.net'), daysLater(2)).changes).toEqual([
      'Name on the tailnet: atlas-1.example-tailnet.ts.net → atlas.example-tailnet.ts.net',
    ]);
  });

  it('answers with a problem for an unknown machine or answer', () => {
    expect(applyDetection(database, { machineId: 'gone', audit: recorded('debian-13') })).toMatchObject({ ok: false });
    expect(applyDetection(database, { machineId, audit: {} })).toMatchObject({ ok: false });
  });

  it('looks up names of public addresses only, and keeps them when nobody answers', async () => {
    apply(
      auditWithAddresses(
        found('192.0.2.10'),
        found('2001:db8::10'),
        found('10.0.0.5', 'private'),
        found('100.64.0.10', 'tailnet', 'tailscale0'),
      ),
    );
    const asked: string[] = [];
    const answer = (names: string[] | null) => (address: string) => {
      asked.push(address);
      return Promise.resolve(address === '192.0.2.10' ? names : null);
    };
    const tried = new Set<string>();
    await lookUpNewAddresses(database, tried, answer(['atlas.example.dev']));
    // The other one had no answer, and is only asked for again by the daily run.
    await lookUpNewAddresses(database, tried, answer([]));
    expect(asked.sort()).toEqual(['192.0.2.10', '2001:db8::10']);
    expect(addressOf('192.0.2.10').reverseNames).toEqual(['atlas.example.dev']);
    expect(addressOf('2001:db8::10')).toMatchObject({ reverseNames: null, reverseLookedUpAt: null });
    await refreshReverseNames(database, answer(null));
    expect(asked).toHaveLength(4);
    expect(addressOf('192.0.2.10').reverseNames).toEqual(['atlas.example.dev']);
    await refreshReverseNames(database, answer([]));
    expect(addressOf('192.0.2.10').reverseNames).toEqual([]);
  });
});
