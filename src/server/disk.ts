import { statfsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DiskState } from '../shared';

/** Less than an update of Fleet needs with its images, a backup and some room for the rest of the machine. */
const nearlyFullBytes = 3_000_000_000;
/** With less than this no new work starts, because it would only fail halfway. */
const fullBytes = 10_000_000;

const diskFullCodes: readonly unknown[] = [
  'ENOSPC',
  'EDQUOT',
  'SQLITE_FULL',
  // SQLite's names for a full disk when it makes room in the file with its index of the WAL.
  'SQLITE_IOERR_SHMSIZE',
  'SQLITE_IOERR_SHMOPEN',
];

/** Drizzle puts the error of SQLite into the cause of its own. */
export function isDiskFull(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return diskFullCodes.includes((error as NodeJS.ErrnoException).code) || isDiskFull(error.cause);
}

/** What the user of this process can still write. Linux keeps some more for root. */
export function readDiskState(directory: string): DiskState {
  const freeBytes = countFreeBytes(directory);
  if (freeBytes < fullBytes) return 'full';
  return freeBytes < nearlyFullBytes ? 'nearly_full' : 'enough';
}

/** Whether a backup fits. What starts with less, such as the nightly backup, fails and is not repeated for a day. */
export function hasRoomForWork(databaseFile: string): boolean {
  const databaseBytes = [databaseFile, `${databaseFile}-wal`].reduce(
    (sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0),
    0,
  );
  return countFreeBytes(dirname(databaseFile)) >= fullBytes + databaseBytes;
}

function countFreeBytes(directory: string) {
  const { bavail, bsize, files, ffree } = statfsSync(directory);
  // No new file can be made then. Some file systems have no such limit and say 0 for both.
  return files > 0 && ffree === 0 ? 0 : bavail * bsize;
}
