import {
  closeSync,
  copyFileSync,
  chmodSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { hasMigrations, unfinishedBackupEnding } from '../database/migrate';
import { isDiskFull } from '../disk';
import { saveToDisk } from '../saveToDisk';
import { databaseFileIn, backupDirectoryIn } from '../settings';

const retentionDays = 14;

const millisecondsPerDay = 86_400_000;
const privateFileMode = 0o600;
/** The names that `backUpDatabase` gives. The colons of the time are replaced by hyphens. */
const damagedReason = 'damaged';
const backupName = /^([a-z-]+)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3})Z\.sqlite$/;

export interface Backup {
  name: string;
  reason: string;
  createdAt: string;
  sizeBytes: number;
}

/**
 * The copies of the database, newest first. Files with other names are not Fleet's and are left out. So are folders and
 * links, because one that cannot be read or removed would stop the page and the cleanup of every other copy.
 */
export function listBackups(dataDirectory: string): Backup[] {
  const directory = backupDirectoryIn(dataDirectory);
  return listFiles(directory)
    .flatMap((name) => {
      const [, reason, day, hours, minutes, seconds] = backupName.exec(name) ?? [];
      const file = lstatSync(join(directory, name), { throwIfNoEntry: false });
      return reason && file?.isFile()
        ? [
            {
              name,
              reason,
              createdAt: `${day}T${hours}:${minutes}:${seconds}Z`,
              sizeBytes: file.size,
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
  removeUnfinishedBackups(backupDirectoryIn(dataDirectory), now);
  return old.map(({ name }) => name);
}

/** What a backup leaves that was killed, with SQLite's own files beside it. A younger one can still be in the making. */
function removeUnfinishedBackups(directory: string, now: number) {
  listFiles(directory)
    .filter((name) => name.includes(`.sqlite${unfinishedBackupEnding}`))
    .map((name) => join(directory, name))
    .filter((file) => now - statSync(file).mtimeMs > millisecondsPerDay)
    .forEach((file) => rmSync(file));
}

/** Copies the files as they are, for a rescue by hand. It cannot be restored. Fleet must not be running. */
export function copyDamagedDatabase(dataDirectory: string): string {
  const databaseFile = databaseFileIn(dataDirectory);
  const directory = backupDirectoryIn(dataDirectory);
  const name = `${damagedReason}-${new Date().toISOString().replaceAll(':', '-')}.sqlite`;
  mkdirSync(directory, { recursive: true });
  try {
    if (existsSync(databaseFile)) {
      copyFileSync(databaseFile, join(directory, name));
    } else {
      // An empty file stands for a missing database, which must not stop a restore either.
      writeFileSync(join(directory, name), '');
    }
    chmodSync(join(directory, name), privateFileMode);
    if (existsSync(`${databaseFile}-wal`)) {
      copyFileSync(`${databaseFile}-wal`, join(directory, `${name}-wal`));
      chmodSync(join(directory, `${name}-wal`), privateFileMode);
      saveToDisk(join(directory, `${name}-wal`));
    }
    saveToDisk(join(directory, name));
  } catch (error) {
    // Half a copy would look like a whole one.
    rmSync(join(directory, name), { force: true });
    rmSync(join(directory, `${name}-wal`), { force: true });
    throw error;
  }
  saveToDisk(directory);
  return name;
}

/** Puts a backup in the place of the database. Fleet must not be running: only the updater on the machine calls this. */
export function restoreBackup(dataDirectory: string, name: string) {
  const reason = backupName.exec(name)?.[1];
  if (!reason) {
    throw new Error(`${name} is not the name of a backup`);
  }
  if (reason === damagedReason) {
    throw new Error(`${name} is a copy of a damaged database, without its newest changes`);
  }
  const databaseFile = databaseFileIn(dataDirectory);
  const temporaryFile = `${databaseFile}.restored`;
  const backupFile = join(backupDirectoryIn(dataDirectory), name);
  try {
    copyFileSync(backupFile, temporaryFile);
    chmodSync(temporaryFile, privateFileMode);
    checkBackup(temporaryFile, name);
    saveToDisk(temporaryFile);
    // SQLite would mix the changes in these into the restored database.
    rmSync(`${databaseFile}-wal`, { force: true });
    rmSync(`${databaseFile}-shm`, { force: true });
    renameSync(temporaryFile, databaseFile);
    saveToDisk(dataDirectory);
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    overwriteDatabase(databaseFile, backupFile, name, error);
  } finally {
    // SQLite makes the other two for a copy from elsewhere that is in WAL mode.
    for (const ending of ['', '-wal', '-shm']) {
      rmSync(`${temporaryFile}${ending}`, { force: true });
    }
  }
}

/**
 * For a disk without room for a second file: uses the space that the database has already. When this is cut off, the
 * database is damaged, but the backup is still there and the updater restores it again at its next start.
 */
function overwriteDatabase(databaseFile: string, backupFile: string, name: string, diskFullError: unknown) {
  checkBackup(backupFile, name);
  const content = readFileSync(backupFile);
  if (!existsSync(databaseFile) || statSync(databaseFile).size < content.length) {
    // The cause tells the updater to try again when there is space.
    throw new Error(`There is not enough space for the backup ${name}`, { cause: diskFullError });
  }
  rmSync(`${databaseFile}-wal`, { force: true });
  rmSync(`${databaseFile}-shm`, { force: true });
  const descriptor = openSync(databaseFile, 'r+');
  try {
    // One call may write only a part.
    for (let written = 0; written < content.length;) {
      written += writeSync(descriptor, content, written, content.length - written, written);
    }
    ftruncateSync(descriptor, content.length);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function checkBackup(file: string, name: string) {
  const copy = new DatabaseDriver(file, { readonly: true });
  try {
    const [result] = copy.pragma('integrity_check') as { integrity_check: string }[];
    if (result?.integrity_check !== 'ok') {
      throw new Error(`The backup ${name} is damaged: ${result?.integrity_check ?? 'no result'}`);
    }
    // SQLite takes an empty file for a good database, and Fleet would start as if it were new.
    if (!hasMigrations(copy)) {
      throw new Error(`${name} is not a database of Fleet`);
    }
  } finally {
    copy.close();
  }
}
