import { z } from 'zod';
import { formatBytes, idSchema, mostLogServers } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { notify } from '../notifications/notify';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readLogServers } from './logServers';

const logSpaceKey = 'log_space';
const millisecondsPerDay = 86_400_000;
const reportAfterDays = 7;
const wantedDays = 30;
/** A day with trouble has far more lines than others. */
const reserve = 1.5;

const bytes = z.number().nonnegative();
const usageSchema = z.object({
  machineId: idSchema,
  usedBytes: bytes,
  /** From here on the server deletes its oldest day. */
  limitBytes: bytes,
  freeBytes: bytes,
  /** Of which it has logs. */
  days: z.int().nonnegative(),
  /** It takes no more logs, because the disk is nearly full. */
  isReadOnly: z.boolean(),
});
export type LogUsage = z.infer<typeof usageSchema>;

const logSpaceSchema = z.object({
  servers: z.array(usageSchema),
  /** Since when there are two log servers, in milliseconds since 1970. */
  twoSince: z.number().nullable(),
  /** When the owner was told how much space the logs need. */
  reportedAt: z.number().nullable(),
});

export const readLogSpaceState = (database: Reader) =>
  readSavedSetting(database, logSpaceKey, logSpaceSchema) ?? { servers: [], twoSince: null, reportedAt: null };

const bytesPerDay = ({ usedBytes, days }: LogUsage) => (days > 0 ? usedBytes / days : 0);

/** How much a server should have for 30 days, from what it uses now. */
export const suggestBytes = (usage: LogUsage) => Math.ceil(bytesPerDay(usage) * wantedDays * reserve);

export function describeSpace(usage: LogUsage): string {
  const wanted = suggestBytes(usage);
  const start = `One day of logs uses about ${formatBytes(bytesPerDay(usage))}, so ${wantedDays} days plus a reserve need ${formatBytes(wanted)}`;
  return wanted <= usage.limitBytes
    ? `${start}. The limit of ${formatBytes(usage.limitBytes)} is enough`
    : `${start}. The limit is ${formatBytes(usage.limitBytes)}, so the oldest days are deleted earlier. Give the log servers larger disks, and install the log server on each again`;
}

/** Those that did not answer keep what was known. Tells the owner once, a week after the second server was added. */
export function saveLogSpace(transaction: Transaction, found: LogUsage[], now = new Date()) {
  const before = readLogSpaceState(transaction);
  const ids = (readLogServers(transaction) ?? []).map(({ machineId }) => machineId);
  const servers = ids.flatMap(
    (id) =>
      found.find(({ machineId }) => machineId === id) ?? before.servers.find(({ machineId }) => machineId === id) ?? [],
  );
  const twoSince = ids.length < mostLogServers ? null : (before.twoSince ?? now.getTime());
  const largest = found.toSorted((first, second) => suggestBytes(second) - suggestBytes(first))[0];
  const isDue =
    before.reportedAt === null &&
    twoSince !== null &&
    now.getTime() - twoSince >= reportAfterDays * millisecondsPerDay &&
    largest !== undefined;
  if (isDue) {
    notify(transaction, {
      dedupeKey: 'log-space',
      kind: 'finding',
      severity: 'notice',
      machineId: largest.machineId,
      title: 'How much space the logs need',
      body: describeSpace(largest),
    });
  }
  writeSavedSetting(transaction, logSpaceKey, {
    servers,
    twoSince,
    reportedAt: isDue ? now.getTime() : before.reportedAt,
  });
}
