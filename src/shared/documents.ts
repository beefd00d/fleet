import { z } from 'zod';
import type { AddressFamily } from './values';

// Shapes of the values stored as JSON in the database.

export const diskSchema = z.object({
  device: z.string(),
  sizeGb: z.number().nonnegative().nullable(),
  type: z.enum(['nvme', 'ssd', 'hdd', 'virtual', 'unknown']),
  mounts: z.array(z.string()),
  raidMembership: z.string().nullable(),
  /** Tells whether it is still the same disk. Missing in rows from before Fleet read it. Never put it in an event or a log. */
  serial: z.string().nullable().optional(),
});
export type Disk = z.infer<typeof diskSchema>;

/** A disk that a Proxmox node gives to a guest, by its name in the settings of the guest. */
export interface GuestDisk {
  name: string;
  sizeGb: number | null;
}

/** An address that a guest uses, or that its settings give it. */
export interface GuestAddress {
  address: string;
  family: AddressFamily;
  /** The network card of the guest, such as `net0`. */
  networkInterface: string;
}

const byteCount = z.number().int().nonnegative();

/** What changes all the time. `saveSection` does not see a difference in it as a new version. */
const spaceSchema = z.object({
  sizeBytes: byteCount,
  usedBytes: byteCount.nullable(),
  freeBytes: byteCount.nullable(),
});
export type StorageSpace = z.infer<typeof spaceSchema>;

/** A partition, a logical volume, or a whole disk or array without partitions. */
const storageVolumeSchema = z.object({
  name: z.string(),
  sizeBytes: byteCount,
  /** Such as `BIOS boot` for a partition, or `thin,pool` for a logical volume. */
  typeName: z.string().nullable(),
  filesystemType: z.string().nullable(),
  label: z.string().nullable(),
  isEncrypted: z.boolean(),
  /** The `id` of the group that it is a member of. */
  group: z.string().nullable(),
  mounts: z.array(z.string()),
});
export type StorageVolume = z.infer<typeof storageVolumeSchema>;

export const diskGroupKinds = ['raid', 'zfs', 'btrfs', 'lvm'] as const;
export type DiskGroupKind = (typeof diskGroupKinds)[number];
export const memberRoles = ['data', 'spare', 'log', 'cache', 'special', 'dedup'] as const;
export type MemberRole = (typeof memberRoles)[number];

const diskGroupSchema = z.object({
  id: z.string(),
  kind: z.enum(diskGroupKinds),
  name: z.string(),
  level: z.string().nullable(),
  /** How many members hold data when none is missing. */
  expectedMembers: byteCount,
  /** Without one that is gone, failed, or still being filled. */
  workingMembers: byteCount,
  /** False for an array that did not start, and a pool that is not imported. */
  isRunning: z.boolean().nullable(),
  members: z.array(
    z.object({
      name: z.string(),
      /** Null for a member that is no part of a disk, such as another group, and for one that is gone. */
      disk: z.string().nullable(),
      role: z.enum(memberRoles),
      isWorking: z.boolean(),
    }),
  ),
  mounts: z.array(z.string()),
  volumes: z.array(storageVolumeSchema),
  space: spaceSchema.nullable(),
});
export type DiskGroup = z.infer<typeof diskGroupSchema>;

/** The section `disks` of the system details. */
export const diskSectionSchema = z.object({
  disks: z.array(
    z.object({
      device: z.string(),
      sizeBytes: byteCount,
      type: diskSchema.shape.type,
      transport: z.string().nullable(),
      model: z.string().nullable(),
      serial: z.string().nullable(),
      mounts: z.array(z.string()),
      volumes: z.array(storageVolumeSchema),
    }),
  ),
  groups: z.array(diskGroupSchema),
});
export type DiskSection = z.infer<typeof diskSectionSchema>;

/** The section `filesystems` of the system details. */
export const filesystemSectionSchema = z.object({
  filesystems: z.array(
    z.object({
      type: z.string(),
      mounts: z.array(z.string()),
      isReadOnly: z.boolean().nullable(),
      /** Missing from an older fleet-audit. */
      options: z.array(z.string()).optional(),
      space: spaceSchema,
      now: z.object({ inodesTotal: z.number(), inodesUsed: z.number().nullable() }).optional(),
    }),
  ),
});
export type FilesystemSection = z.infer<typeof filesystemSectionSchema>;

export const watchedFolderSchema = z.object({
  path: z.string().min(1),
  label: z.string(),
  expectedEverySeconds: z.number().int().positive(),
  lastChangeAt: z.iso.datetime().nullable(),
});
export type WatchedFolder = z.infer<typeof watchedFolderSchema>;

export const waitingPackageSchema = z.object({
  name: z.string(),
  installed: z.string().nullable(),
  available: z.string(),
  isSecurity: z.boolean(),
  /** When Fleet saw it waiting for the first time. A newer version of the same package keeps it. */
  firstSeenAt: z.iso.datetime(),
});
export type WaitingPackage = z.infer<typeof waitingPackageSchema>;

// The machine as it was when a benchmark ran, so that results still make sense after it changes or is deleted.
export const benchmarkMachineSchema = z.object({
  name: z.string().nullable(),
  provider: z.string().nullable(),
  productName: z.string().nullable(),
  location: z.string().nullable(),
  threads: z.number().nullable(),
  cpuModel: z.string().nullable(),
  ramMb: z.number().nullable(),
  diskTotalGb: z.number().nullable(),
  priceCents: z.number().int().nullable(),
  termMonths: z.number().int().nullable(),
});
export type BenchmarkMachine = z.infer<typeof benchmarkMachineSchema>;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
