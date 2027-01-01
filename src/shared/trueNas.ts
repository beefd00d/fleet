import { z } from 'zod';
import { httpsPort } from './home';
import { idSchema } from './formats';

// What Fleet knows about a TrueNAS system, from Pulse or from its own API. It only looks: nothing here starts anything there.

const amount = z.number().nonnegative().nullable();
const isoMoment = z.iso.datetime().nullable();

const poolSchema = z.object({
  name: z.string(),
  /** Of ZFS, such as `ONLINE` or `DEGRADED`. */
  status: z.string(),
  isHealthy: z.boolean(),
  /** The pool that TrueNAS itself is on. */
  isBoot: z.boolean(),
  usedBytes: amount,
  sizeBytes: amount,
  /** What ZFS says about the status, or null. */
  detail: z.string().nullable(),
  /** A scrub or a repair that runs now, or null. */
  running: z.object({ name: z.string(), percent: amount }).nullable(),
});
export type TrueNasPool = z.infer<typeof poolSchema>;

export const onlinePool = 'ONLINE';
/** It has lost a disk and still works. */
export const degradedPool = 'DEGRADED';
/** Such as `FAULTED`, `UNAVAIL` or `SUSPENDED`: nobody can use what is on it. */
export const isPoolFaulted = ({ status }: Pick<TrueNasPool, 'status'>) =>
  status !== onlinePool && status !== degradedPool;

const rankOf = (pool: TrueNasPool) => {
  if (isPoolFaulted(pool)) return 0;
  if (pool.status === degradedPool) return 1;
  return pool.isHealthy ? 3 : 2;
};
/** The worst first. */
export const comparePools = (first: TrueNasPool, second: TrueNasPool) => rankOf(first) - rankOf(second);

const diskSchema = z.object({
  name: z.string(),
  serial: z.string().nullable(),
  model: z.string().nullable(),
  sizeBytes: amount,
  pool: z.string().nullable(),
  temperature: z.number().nullable(),
  /** Of ZFS. Null for a disk that is in no pool. */
  status: z.string().nullable(),
  /** Reads, writes and checksums that failed. */
  errorCount: amount,
});
export type TrueNasDisk = z.infer<typeof diskSchema>;

const alertSchema = z.object({
  id: z.string(),
  /** The kind of alert, as TrueNAS names it, such as `VolumeStatus`. */
  kind: z.string(),
  level: z.string(),
  text: z.string(),
  since: isoMoment,
});

const replicationSchema = z.object({
  id: z.string(),
  name: z.string(),
  isEnabled: z.boolean(),
  /** Such as `FINISHED`, `ERROR` or `PENDING`. */
  state: z.string().nullable(),
  problem: z.string().nullable(),
  endedAt: isoMoment,
});

const appSchema = z.object({
  name: z.string(),
  state: z.string(),
  hasUpdate: z.boolean(),
  /** TCP ports of the system that lead to it. */
  ports: z.array(z.int()),
});

/** A part is null when it could not be read, and `notRead` then says why. */
export const trueNasDataSchema = z.object({
  version: z.string(),
  cpuModel: z.string().nullable(),
  threads: amount,
  startedAt: isoMoment,
  cpuPercent: amount,
  memoryTotalBytes: amount,
  /** Without the cache of ZFS, which TrueNAS gives back when something else needs it. */
  memoryUsedBytes: amount,
  cacheBytes: amount,
  pools: z.array(poolSchema).nullable(),
  disks: z.array(diskSchema).nullable(),
  /** Without those that the owner has dismissed there. */
  alerts: z.array(alertSchema).nullable(),
  replications: z.array(replicationSchema).nullable(),
  /** Those that start with the system and do not run. */
  stoppedServices: z.array(z.string()).nullable(),
  apps: z.array(appSchema).nullable(),
  virtualMachines: z.array(z.object({ name: z.string(), state: z.string() })).nullable(),
  /** Pulse never says it. */
  update: z.object({ newVersion: z.string().nullable(), problem: z.string().nullable() }).nullable(),
  /** Whether the key that Fleet keeps may do more than look. Null when TrueNAS did not say, and from Pulse. */
  canChange: z.boolean().nullable(),
  notRead: z.array(z.string()),
});
export type TrueNasData = z.infer<typeof trueNasDataSchema>;

/** What Pulse says about a TrueNAS system, in its part of the table `snapshot`. */
const pulseTrueNasSchema = z.object({
  /** When Pulse itself read it. Pulse repeats the last answer of a system that is gone. */
  readAt: z.iso.datetime(),
  data: trueNasDataSchema,
});
export type PulseTrueNas = z.infer<typeof pulseTrueNasSchema>;
/** Null for a payload without one. */
export const readPulseTrueNas = (payload: unknown): PulseTrueNas | null =>
  z.object({ trueNas: pulseTrueNasSchema }).safeParse(payload).data?.trueNas ?? null;

export const trueNasSources = { pulse: 'Pulse', truenas: 'TrueNAS' } as const;
export type TrueNasSource = keyof typeof trueNasSources;

/** `key` and `certificate` end only when the owner does something. */
const problemKinds = ['key', 'certificate', 'unreachable', 'answer'] as const;
const problemSchema = z.object({
  kind: z.enum(problemKinds),
  text: z.string(),
  failedAt: z.iso.datetime(),
  /** Of the certificate that was shown and that the owner has not confirmed. */
  fingerprint: z.string().nullable(),
});
export type TrueNasProblem = z.infer<typeof problemSchema>;

/** What the look with a key of Fleet's own found, in the table `snapshot`. A failure leaves the last good answer in place. */
export const trueNasSnapshotSchema = z.object({
  data: trueNasDataSchema.nullable(),
  problem: problemSchema.nullable(),
});
export type TrueNasSnapshot = z.infer<typeof trueNasSnapshotSchema>;

const highestPort = 65_535;
/** SHA-256 in the form that browsers and OpenSSL show. */
export const certificateFingerprintSchema = z
  .string()
  .regex(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/, 'This is not a SHA-256 fingerprint');

const apiKeyPattern = /^\d{1,9}-[A-Za-z0-9]{32,128}$/;

export const saveTrueNasAccessSchema = z.strictObject({
  machineId: idSchema,
  address: z.ipv4('Choose an address of this machine'),
  port: z.int('Enter a port').min(1, 'Enter a port').max(highestPort, 'Enter a port').default(httpsPort),
  username: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.$@\\-]{0,99}$/, 'Enter the user that the key belongs to')
    // A user is saved and shown, unlike a key.
    .refine((name) => !apiKeyPattern.test(name), 'This is a key. Enter the user that it belongs to'),
  apiKey: z.string().trim().regex(apiKeyPattern, 'A TrueNAS API key is a number, a hyphen and 64 letters and digits'),
});
export type TrueNasAccessInput = z.infer<typeof saveTrueNasAccessSchema>;

export const trustCertificateSchema = z.strictObject({
  machineId: idSchema,
  fingerprint: certificateFingerprintSchema,
});
export type TrustedCertificate = z.infer<typeof trustCertificateSchema>;
