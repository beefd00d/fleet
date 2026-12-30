import { z } from 'zod';

// Shapes of the values stored as JSON in the database.

export const diskSchema = z.object({
  device: z.string(),
  sizeGb: z.number().nonnegative().nullable(),
  type: z.enum(['nvme', 'ssd', 'hdd', 'virtual', 'unknown']),
  mounts: z.array(z.string()),
  raidMembership: z.string().nullable(),
});
export type Disk = z.infer<typeof diskSchema>;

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
