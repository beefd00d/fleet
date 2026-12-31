import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describeAudit } from '../../src/server/detection/describeAudit';
import { describeStorage, type VolumeEntry } from '../../src/server/machines/describeStorage';
import { describeDiskKind, formatBytes, type DiskGroup } from '../../src/shared';

function read(name: string) {
  const detection = describeAudit(JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')));
  if (!detection?.specs.disks) throw new Error(`${name} has no disks`);
  return {
    disks: detection.specs.disks,
    diskSection: detection.disks,
    filesystemSection: detection.filesystems,
  };
}
const describeRecorded = (name: string) => describeStorage(read(name));
const lines = (volumes: VolumeEntry[] | null | undefined) =>
  volumes?.map(({ name, filesystem, use, space }) => [name, filesystem, use, space?.text ?? null]);

describe('describeStorage', () => {
  it('shows a ZFS mirror as one pool, and a volume group on another disk', () => {
    const { disks, groups, filesystems } = describeRecorded('disks-zfs-mirror');
    expect(disks?.map(({ device, kind, size, membership }) => [device, kind, size, membership])).toEqual([
      ['nvme0n1', 'NVMe SSD', '932 GB', null],
      ['nvme1n1', 'NVMe SSD', '932 GB', null],
      ['sda', 'SATA SSD', '447 GB', 'Part of LVM volume group backup'],
    ]);
    expect(disks?.[0]).toMatchObject({ model: 'Example NVMe 1TB', serial: 'EXAMPLE-NVME-0001', isSystemDisk: true });
    expect(lines(disks?.[0]?.volumes)).toEqual([
      ['nvme0n1p1', null, 'BIOS boot', null],
      ['nvme0n1p2', 'vfat', 'Not mounted', null],
      ['nvme0n1p3', null, 'Part of ZFS pool rpool, with nvme1n1', null],
    ]);
    expect(disks?.[2]?.volumes).toEqual([]);
    expect(groups).toMatchObject([
      {
        title: 'ZFS pool rpool',
        level: 'Mirror',
        size: '899 GB',
        members: ['nvme0n1p3 on nvme0n1', 'nvme1n1p3 on nvme1n1'],
        incomplete: null,
        use: 'Mounted on /, /rpool, /rpool/data',
        space: { text: '212 GB used, 687 GB free of 899 GB', usedPercent: 24 },
      },
      {
        title: 'LVM volume group backup',
        members: ['sda'],
        space: { text: '350 GB given to volumes, 97 GB free of 447 GB' },
      },
    ]);
    expect(groups[1]?.volumes).toMatchObject([
      { name: 'files', isReadOnly: false, use: 'Mounted on /mnt/backup', label: 'files', space: { usedPercent: 92 } },
      { name: 'old-files', isReadOnly: true },
    ]);
    // Everything is shown where it belongs.
    expect(filesystems).toEqual([]);
  });

  it('keeps the arrays, pools and volume groups in one order, whatever the order in the section', () => {
    const { diskSection, ...rest } = read('disks-zfs-mirror');
    const [pool, volumeGroup] = diskSection?.groups ?? [];
    if (!diskSection || !pool || !volumeGroup) throw new Error('The pool and the volume group are missing');
    const array = (name: string): DiskGroup => ({ ...pool, id: `raid:${name}`, kind: 'raid', name });
    const groups = [volumeGroup, array('md10'), pool, array('md2')];
    expect(
      describeStorage({ ...rest, diskSection: { ...diskSection, groups } }).groups.map(({ title }) => title),
    ).toEqual(['RAID array md2', 'RAID array md10', 'ZFS pool rpool', 'LVM volume group backup']);
  });

  it('says which part of an array is missing', () => {
    const { disks, groups } = describeRecorded('disks-raid1-missing-disk');
    expect(disks).toMatchObject([{ device: 'sda', kind: 'SATA hard disk', membership: null, isSystemDisk: true }]);
    expect(groups.map(({ title, level, members, incomplete }) => [title, level, members, incomplete])).toEqual([
      ['RAID array md0', 'RAID 1, mirror', ['sda1 on sda'], '1 of 2 members working'],
      ['RAID array md1', 'RAID 1, mirror', ['sda2 on sda'], '1 of 2 members working'],
    ]);
    expect(groups[1]?.volumes).toMatchObject([
      { name: 'md1', isEncrypted: true, filesystem: 'ext4', use: 'Mounted on /' },
    ]);
  });

  it('shows Btrfs over two disks once', () => {
    const { disks, groups, filesystems } = describeRecorded('disks-btrfs-two-disks');
    expect(disks?.map(({ device, kind, volumes }) => [device, kind, volumes?.length])).toEqual([
      ['sda', 'SATA SSD', 3],
      ['sdb', 'SATA hard disk', 0],
      ['sdc', 'USB disk', 0],
    ]);
    expect(disks?.[1]?.membership).toBe('Part of Btrfs filesystem data, with sdc');
    expect(disks?.[0]?.volumes?.[1]).toMatchObject({ filesystem: null, use: 'Swap space' });
    expect(groups).toMatchObject([
      {
        title: 'Btrfs filesystem data',
        level: 'RAID 1, mirror',
        members: ['sdb', 'sdc'],
        use: 'Mounted on /srv/data, /srv/photos',
      },
    ]);
    expect(filesystems).toEqual([]);
  });

  it('leaves out what a disk does not say', () => {
    expect(describeRecorded('disks-no-model').disks).toMatchObject([
      { device: 'vda', kind: 'Virtual disk', model: null, serial: null, isSystemDisk: true },
      { device: 'vdb', volumes: [], membership: null },
    ]);
    expect(describeRecorded('disks-virtual-disk').disks).toMatchObject([{ model: 'QEMU HARDDISK', size: '80 GB' }]);
  });

  it('shows what an older fleet-audit gives', () => {
    const { disks, groups, filesystems } = describeRecorded('debian-13');
    expect(disks).toMatchObject([{ device: 'vda', size: '80 GB', volumes: null, use: 'Mounted on /, /boot/efi' }]);
    expect(groups).toEqual([]);
    expect(filesystems).toMatchObject([
      { name: '/', filesystem: 'ext4', size: '79 GB', space: null },
      { name: '/boot/efi', filesystem: 'vfat', size: '124 MB' },
    ]);
  });

  it('shows the filesystems of a container, which has no disks', () => {
    const { filesystemSection } = read('disks-no-model');
    const page = describeStorage({ disks: null, diskSection: null, filesystemSection });
    expect(page.disks).toBeNull();
    expect(page.filesystems).toMatchObject([{ name: '/', use: null, space: { usedPercent: 24 } }]);
    expect(describeStorage({ disks: null, diskSection: null, filesystemSection: null }).filesystems).toEqual([]);
  });

  it('says that a whole disk is encrypted, and names no use for a volume that has none', () => {
    const { diskSection, ...rest } = read('disks-zfs-mirror');
    const last = diskSection?.disks[2];
    const files = diskSection?.groups[1]?.volumes[0];
    if (!diskSection || !last?.volumes[0] || !files) throw new Error('The recorded machine has a volume group');
    last.volumes[0].isEncrypted = true;
    Object.assign(files, { mounts: [], filesystemType: null });
    const { disks, groups } = describeStorage({ ...rest, diskSection });
    expect(disks?.[2]).toMatchObject({ isEncrypted: true, membership: 'Part of LVM volume group backup' });
    expect(groups[1]?.volumes[0]).toMatchObject({ use: 'No filesystem found', space: null });
  });

  it('does not show details of other disks than the machine has now', () => {
    const { disks, ...rest } = read('disks-zfs-mirror');
    const page = describeStorage({ ...rest, disks: disks.slice(1) });
    expect(page.disks).toMatchObject([{ device: 'nvme1n1', volumes: null }, { device: 'sda' }]);
    expect(page.groups).toEqual([]);
  });

  it('puts the system disk first and sorts the others by number', () => {
    const {
      disks: [example],
      ...rest
    } = read('disks-no-model');
    if (!example) throw new Error('The recorded machine has a disk');
    const disks = ['nvme10n1', 'nvme2n1', 'sdb', 'sda'].map((device) => ({
      ...example,
      device,
      mounts: device === 'sdb' ? ['/'] : [],
    }));
    const page = describeStorage({ ...rest, disks, diskSection: null });
    expect(page.disks?.map(({ device }) => device)).toEqual(['sdb', 'nvme2n1', 'nvme10n1', 'sda']);
  });

  it('names spares, members that stopped, and shortens a long list of places', () => {
    const { diskSection, ...rest } = read('disks-zfs-mirror');
    const [pool] = diskSection?.groups ?? [];
    if (!diskSection || !pool) throw new Error('The recorded machine has a pool');
    const group: DiskGroup = {
      ...pool,
      workingMembers: 1,
      isRunning: false,
      mounts: Array.from({ length: 9 }, (_, number) => `/data/${number}`),
      members: [
        { name: 'sdb1', disk: 'sdb', role: 'data', isWorking: true },
        { name: 'was sdc1', disk: null, role: 'data', isWorking: false },
        { name: 'sdd', disk: 'sdd', role: 'spare', isWorking: true },
      ],
    };
    const { groups } = describeStorage({ ...rest, diskSection: { ...diskSection, groups: [group] } });
    expect(groups[0]).toMatchObject({
      members: ['sdb1 on sdb', 'was sdc1 (not working)', 'sdd (spare)'],
      incomplete: '1 of 2 members working',
      isStopped: true,
      use: 'Mounted on /data/0, /data/1, /data/2, /data/3, /data/4, /data/5 and 3 more',
    });
  });
});

it('names the kinds of disk in plain words', () => {
  const kind = (device: string, type: 'nvme' | 'ssd' | 'hdd' | 'virtual' | 'unknown', transport: string | null) =>
    describeDiskKind({ device, type, transport });
  expect(kind('sda', 'hdd', null)).toBe('Hard disk');
  expect(kind('sda', 'hdd', 'sas')).toBe('SAS hard disk');
  expect(kind('sda', 'hdd', 'usb')).toBe('USB disk');
  expect(kind('sda', 'ssd', 'iscsi')).toBe('Network disk');
  expect(kind('mmcblk0', 'ssd', null)).toBe('Memory card or eMMC');
  expect(kind('sda', 'virtual', 'usb')).toBe('Virtual disk');
  expect(kind('sda', 'unknown', null)).toBe('Disk of an unknown kind');
});

it('writes sizes as df does', () => {
  const gigabyte = 1024 ** 3;
  expect([0, 1000, 512 * 1024 ** 2, gigabyte, 1.5 * gigabyte, 931.5 * gigabyte].map(formatBytes)).toEqual([
    '0 MB',
    '1 MB',
    '512 MB',
    '1 GB',
    '1.5 GB',
    '932 GB',
  ]);
});
