import {
  closeSync,
  copyFileSync,
  chmodSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { databaseFileIn, backupDirectoryIn } from '../settings';

export const retentionDays = 14;

const millisecondsPerDay = 86_400_000;
const privateFileMode = 0o600;
/** The names that `backUpDatabase` gives. The colons of the time are replaced by hyphens. */
const backupName = /^([a-z-]+)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3})Z\.sqlite$/;

export interface Backup {
  name: string;
  reason: string;
  createdAt: string;
  sizeBytes: number;
}

/** The copies of the database, newest first. Files with other names are not Fleet's and are left out. */
export function listBackups(dataDirectory: string): Backup[] {
  const directory = backupDirectoryIn(dataDirectory);
  return listFiles(directory)
    .flatMap((name) => {
      const [, reason, day, hours, minutes, seconds] = backupName.exec(name) ?? [];
      return reason
        ? [
            {
              name,
              reason,
              createdAt: `${day}T${hours}:${minutes}:${seconds}Z`,
              sizeBytes: statSync(join(directory, name)).size,
            },
          ]
        : [];
    })
    .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
}

function listFiles(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

/** Call this only after a new backup was made, so that a Fleet that was off for weeks never deletes its last one. */
export function removeOldBackups(dataDirectory: string, now = Date.now()): string[] {
  const old = listBackups(dataDirectory).filter(
    ({ createdAt }) => now - Date.parse(createdAt) > retentionDays * millisecondsPerDay,
  );
  old.forEach(({ name }) => {
    rmSync(join(backupDirectoryIn(dataDirectory), name));
    rmSync(join(backupDirectoryIn(dataDirectory), `${name}-wal`), { force: true });
  });
  return old.map(({ name }) => name);
}

/** Copies the files as they are, for a rescue by hand. It cannot be restored. Fleet must not be running. */
export function copyDamagedDatabase(dataDirectory: string): string {
  const databaseFile = databaseFileIn(dataDirectory);
  const directory = backupDirectoryIn(dataDirectory);
  const name = `damaged-${new Date().toISOString().replaceAll(':', '-')}.sqlite`;
  mkdirSync(directory, { recursive: true });
  copyFileSync(databaseFile, join(directory, name));
  chmodSync(join(directory, name), privateFileMode);
  if (existsSync(`${databaseFile}-wal`)) {
    copyFileSync(`${databaseFile}-wal`, join(directory, `${name}-wal`));
    chmodSync(join(directory, `${name}-wal`), privateFileMode);
    saveToDisk(join(directory, `${name}-wal`));
  }
  saveToDisk(join(directory, name));
  saveToDisk(directory);
  return name;
}

/** Puts a backup in the place of the database. Fleet must not be running: only the updater on the machine calls this. */
export function restoreBackup(dataDirectory: string, name: string) {
  if (!backupName.test(name)) {
    throw new Error(`${name} is not the name of a backup`);
  }
  const databaseFile = databaseFileIn(dataDirectory);
  const temporaryFile = `${databaseFile}.restored`;
  copyFileSync(join(backupDirectoryIn(dataDirectory), name), temporaryFile);
  chmodSync(temporaryFile, privateFileMode);
  const copy = new DatabaseDriver(temporaryFile, { readonly: true });
  try {
    const [result] = copy.pragma('integrity_check') as { integrity_check: string }[];
    if (result?.integrity_check !== 'ok') {
      throw new Error(`The backup ${name} is damaged: ${result?.integrity_check ?? 'no result'}`);
    }
  } finally {
    copy.close();
  }
  saveToDisk(temporaryFile);
  // SQLite would mix the changes in these into the restored database.
  rmSync(`${databaseFile}-wal`, { force: true });
  rmSync(`${databaseFile}-shm`, { force: true });
  renameSync(temporaryFile, databaseFile);
  saveToDisk(dataDirectory);
}

function saveToDisk(path: string) {
  const descriptor = openSync(path, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
