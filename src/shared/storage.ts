import type { DiskGroup, DiskGroupKind, DiskSection, MemberRole } from './documents';

const bytesPerMegabyte = 1024 ** 2;
const bytesPerGigabyte = 1024 ** 3;
const smallGigabytes = 10;

/** Such as `931 GB`, `1.5 GB` or `512 MB`, in the units of `df -h`. */
export function formatBytes(bytes: number): string {
  const gigabytes = bytes / bytesPerGigabyte;
  if (gigabytes >= smallGigabytes) return `${Math.round(gigabytes)} GB`;
  if (gigabytes >= 1) return `${Number(gigabytes.toFixed(1))} GB`;
  return `${bytes === 0 ? 0 : Math.max(1, Math.round(bytes / bytesPerMegabyte))} MB`;
}

const networkTransports = ['iscsi', 'fc', 'fcoe'];
const memoryCardName = /^mmcblk\d/;

type StoredDisk = DiskSection['disks'][number];

/** Which kind of disk it is, in plain words. */
export function describeDiskKind({ device, type, transport }: Pick<StoredDisk, 'device' | 'type' | 'transport'>) {
  if (type === 'virtual') return 'Virtual disk';
  // An adapter often says something wrong about the disk behind it.
  if (transport === 'usb') return 'USB disk';
  if (transport && networkTransports.includes(transport)) return 'Network disk';
  if (memoryCardName.test(device)) return 'Memory card or eMMC';
  if (type === 'nvme') return 'NVMe SSD';
  const connection = transport === 'sata' || transport === 'sas' ? `${transport.toUpperCase()} ` : '';
  if (type === 'ssd') return `${connection}SSD`;
  if (type === 'hdd') return connection ? `${connection}hard disk` : 'Hard disk';
  return 'Disk of an unknown kind';
}

const groupKindNames: Record<DiskGroupKind, string> = {
  raid: 'RAID array',
  zfs: 'ZFS pool',
  btrfs: 'Btrfs filesystem',
  lvm: 'LVM volume group',
};

export const describeGroupName = ({ kind, name }: Pick<DiskGroup, 'kind' | 'name'>) =>
  `${groupKindNames[kind]} ${name}`;

const levelNames: Partial<Record<string, string>> = {
  raid0: 'RAID 0, no redundancy',
  raid1: 'RAID 1, mirror',
  raid1c3: 'RAID 1, three copies',
  raid1c4: 'RAID 1, four copies',
  raid4: 'RAID 4',
  raid5: 'RAID 5',
  raid6: 'RAID 6',
  raid10: 'RAID 10',
  mirror: 'Mirror',
  raidz1: 'RAID-Z1',
  raidz2: 'RAID-Z2',
  raidz3: 'RAID-Z3',
  stripe: 'No redundancy',
  linear: 'No redundancy',
  single: 'No redundancy',
  dup: 'Two copies on one disk',
  mixed: 'Mixed levels',
};

// The machine decides what the level is, and an object also has `constructor`.
export const describeLevel = (level: string) => (Object.hasOwn(levelNames, level) ? levelNames[level] : null) ?? level;

export const memberRoleLabels: Record<Exclude<MemberRole, 'data'>, string> = {
  spare: 'spare',
  log: 'log',
  cache: 'cache',
  special: 'special',
  dedup: 'deduplication',
};
