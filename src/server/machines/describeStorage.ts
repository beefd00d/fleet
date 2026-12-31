import {
  describeDiskKind,
  describeGroupName,
  describeLevel,
  diskGroupKinds,
  formatBytes,
  memberRoleLabels,
  type Disk,
  type DiskGroup,
  type DiskSection,
  type FilesystemSection,
  type StorageSpace,
  type StorageVolume,
} from '../../shared';

const systemMount = '/';
// Containers and ZFS can mount one filesystem in hundreds of places.
const longestMountList = 6;

/** What a partition can hold in place of files. */
const otherContents: Partial<Record<string, string>> = {
  swap: 'Swap space',
  crypto_LUKS: 'Encrypted, and not opened',
  LVM2_member: 'Prepared for LVM, but in no volume group',
  linux_raid_member: 'Part of a RAID array that is not running',
};

export interface SpaceUse {
  text: string;
  usedPercent: number;
}

/** A partition, volume or filesystem. */
export interface VolumeEntry {
  name: string;
  size: string;
  /** Null for something that holds no filesystem. */
  filesystem: string | null;
  label: string | null;
  isEncrypted: boolean;
  isReadOnly: boolean;
  /** Where it is mounted, or what it is for. Null when the name says it. */
  use: string | null;
  space: SpaceUse | null;
}

export interface DiskEntry {
  device: string;
  kind: string;
  size: string;
  model: string | null;
  serial: string | null;
  isSystemDisk: boolean;
  /** The whole disk. For a part of it, the part says so. */
  isEncrypted: boolean;
  /** For a disk that belongs to a group as a whole, such as `Part of ZFS pool rpool, with sdb`. */
  membership: string | null;
  /** Null when `fleet-audit` on the machine does not report them yet. */
  volumes: VolumeEntry[] | null;
  /** Where any part of the disk is mounted, when its parts are not known. */
  use: string | null;
}

export interface GroupEntry {
  id: string;
  title: string;
  level: string | null;
  size: string | null;
  members: string[];
  /** Such as `1 of 2 members working`. Null when all are. */
  incomplete: string | null;
  isStopped: boolean;
  isReadOnly: boolean;
  use: string | null;
  space: SpaceUse | null;
  volumes: VolumeEntry[];
}

export interface StoragePage {
  /** Null when the disks of the machine are not known. */
  disks: DiskEntry[] | null;
  groups: GroupEntry[];
  /** Filesystems that no disk or group shows, such as all of those in a container. */
  filesystems: VolumeEntry[];
}

interface Sources {
  /** The short form in the row of the machine, for when there is no section yet. */
  disks: Disk[] | null;
  diskSection: DiskSection | null;
  filesystemSection: FilesystemSection | null;
}

type StoredDisk = DiskSection['disks'][number];
type StoredFilesystem = FilesystemSection['filesystems'][number];

/** Puts together what the Disks tab of a machine shows. */
export function describeStorage({ disks, diskSection, filesystemSection }: Sources): StoragePage {
  const filesystems = filesystemSection?.filesystems ?? [];
  // The section stays when only the short form could be read, and may then be about other disks.
  if (!diskSection || (disks && listDevices(disks) !== listDevices(diskSection.disks))) {
    return {
      disks: disks && sortDisks(disks).map(describeShortDisk),
      groups: [],
      filesystems: filesystems.map(describeFilesystem),
    };
  }

  const { groups } = diskSection;
  const groupOf = new Map(groups.map((group) => [group.id, group]));
  const shown = new Set<StoredFilesystem>();
  const findFilesystem = (mounts: string[]) => {
    const candidates = filesystems.filter((filesystem) => filesystem.mounts.some((mount) => mounts.includes(mount)));
    // Two can be mounted at the same place, one over the other.
    const found = candidates.find((filesystem) => !shown.has(filesystem)) ?? candidates[0];
    if (found) shown.add(found);
    return found;
  };

  const describeVolume = (volume: StorageVolume, disk?: string): VolumeEntry => {
    const filesystem = findFilesystem(volume.mounts);
    const isMember = volume.group !== null;
    const holdsFiles = !isMember && volume.filesystemType !== null && !(volume.filesystemType in otherContents);
    return {
      name: volume.name,
      size: formatBytes(volume.sizeBytes),
      filesystem: holdsFiles ? volume.filesystemType : null,
      label: isMember ? null : volume.label,
      isEncrypted: volume.isEncrypted,
      isReadOnly: filesystem?.isReadOnly ?? false,
      use: describeUse(volume, groupOf, disk),
      space: filesystem ? describeSpace(filesystem.space) : null,
    };
  };

  const describeDisk = ({ volumes, ...disk }: StoredDisk): DiskEntry => {
    // A disk that belongs to a group as a whole has no parts to list.
    const wholeDisk = volumes.find(({ name, group }) => name === disk.device && group !== null);
    return {
      device: disk.device,
      kind: describeDiskKind(disk),
      size: formatBytes(disk.sizeBytes),
      model: disk.model,
      serial: disk.serial,
      isSystemDisk: disk.mounts.includes(systemMount),
      isEncrypted: wholeDisk?.isEncrypted ?? false,
      membership: wholeDisk ? describeUse(wholeDisk, groupOf, disk.device) : null,
      volumes: wholeDisk ? [] : volumes.map((volume) => describeVolume(volume, disk.device)),
      use: null,
    };
  };

  const describeGroup = (group: DiskGroup): GroupEntry => {
    const filesystem = findFilesystem(group.mounts);
    const space = filesystem?.space ?? group.space;
    return {
      id: group.id,
      title: describeGroupName(group),
      level: group.level && describeLevel(group.level),
      size: space && formatBytes(space.sizeBytes),
      members: group.members.map(describeMember),
      incomplete:
        group.workingMembers < group.expectedMembers
          ? `${group.workingMembers} of ${group.expectedMembers} members working`
          : null,
      isStopped: group.isRunning === false,
      isReadOnly: filesystem?.isReadOnly ?? false,
      use: group.mounts.length === 0 ? null : describeMounts(group.mounts),
      space: space && describeSpace(space, group.kind === 'lvm' ? 'given to volumes' : 'used'),
      volumes: group.volumes.map((volume) => describeVolume(volume)),
    };
  };

  const diskEntries = sortDisks(diskSection.disks).map(describeDisk);
  const groupEntries = sortGroups(groups).map(describeGroup);
  return {
    disks: diskEntries,
    groups: groupEntries,
    filesystems: filesystems.filter((filesystem) => !shown.has(filesystem)).map(describeFilesystem),
  };
}

const listDevices = (disks: { device: string }[]) =>
  disks
    .map(({ device }) => device)
    .sort()
    .join(' ');

/** The disk with the system first, then by name, with sda2 before sda10. */
const sortDisks = <Listed extends { device: string; mounts: string[] }>(disks: Listed[]): Listed[] =>
  [...disks].sort(
    (first, second) =>
      Number(second.mounts.includes(systemMount)) - Number(first.mounts.includes(systemMount)) ||
      first.device.localeCompare(second.device, 'en', { numeric: true }),
  );

/** From the disks up, as an array can hold a volume group. The section has them in an order for comparing its versions. */
const sortGroups = (groups: DiskGroup[]): DiskGroup[] =>
  groups.toSorted(
    (first, second) =>
      diskGroupKinds.indexOf(first.kind) - diskGroupKinds.indexOf(second.kind) ||
      describeGroupName(first).localeCompare(describeGroupName(second), 'en', { numeric: true }),
  );

const describeShortDisk = ({ device, type, sizeGb, mounts, raidMembership }: Disk): DiskEntry => ({
  device,
  kind: describeDiskKind({ device, type, transport: null }),
  size: sizeGb === null ? 'Unknown size' : `${sizeGb} GB`,
  model: null,
  serial: null,
  isSystemDisk: mounts.includes(systemMount),
  isEncrypted: false,
  membership: raidMembership && `Part of ${raidMembership}`,
  volumes: null,
  use: mounts.length === 0 ? null : describeMounts(mounts),
});

const describeFilesystem = ({ type, mounts, isReadOnly, space }: StoredFilesystem): VolumeEntry => ({
  name: mounts[0] ?? type,
  size: formatBytes(space.sizeBytes),
  filesystem: type,
  label: null,
  isEncrypted: false,
  isReadOnly: isReadOnly ?? false,
  use: mounts.length > 1 ? describeMounts(mounts) : null,
  space: describeSpace(space),
});

function describeMounts(mounts: string[]): string {
  const more = mounts.length - longestMountList;
  return `Mounted on ${mounts.slice(0, longestMountList).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** `disk` is the one that holds the volume, so that the other members can be named. */
function describeUse(volume: StorageVolume, groupOf: Map<string, DiskGroup>, disk?: string): string {
  const { group, mounts, filesystemType, typeName } = volume;
  if (group !== null) {
    const known = groupOf.get(group);
    return known ? describeMembership(known, disk) : 'Part of a group that is not known';
  }
  if (mounts.length > 0) return describeMounts(mounts);
  if (filesystemType !== null) return otherContents[filesystemType] ?? 'Not mounted';
  // What a partition is for, such as "BIOS boot".
  return typeName ?? 'No filesystem found';
}

function describeMembership(group: DiskGroup, ownDisk?: string): string {
  const others = new Set(
    ownDisk
      ? group.members
          // One that is gone has no disk, only the name of a former one.
          .filter(({ disk, isWorking }) => disk !== null || isWorking)
          .map(({ name, disk }) => disk ?? name)
          .filter((name) => name !== ownDisk)
      : [],
  );
  return `Part of ${describeGroupName(group)}${others.size > 0 ? `, with ${[...others].join(', ')}` : ''}`;
}

function describeMember({ name, disk, role, isWorking }: DiskGroup['members'][number]): string {
  const notes = [...(role === 'data' ? [] : [memberRoleLabels[role]]), ...(isWorking ? [] : ['not working'])];
  return [
    name,
    ...(disk && disk !== name ? [`on ${disk}`] : []),
    ...(notes.length > 0 ? [`(${notes.join(', ')})`] : []),
  ].join(' ');
}

function describeSpace({ sizeBytes, usedBytes, freeBytes }: StorageSpace, usedWord = 'used'): SpaceUse | null {
  if (usedBytes === null || freeBytes === null) return null;
  const available = usedBytes + freeBytes;
  return {
    text: `${formatBytes(usedBytes)} ${usedWord}, ${formatBytes(freeBytes)} free of ${formatBytes(sizeBytes)}`,
    // Rounded up and without what is kept for root, as `df` does.
    usedPercent: available === 0 ? 0 : Math.ceil((usedBytes / available) * 100),
  };
}
