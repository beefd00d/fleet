import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { isDiskFull, readDiskState } from '../disk';
import * as schema from './schema';

const lockWaitMilliseconds = 5000;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;

export function openDatabase(databaseFile: string) {
  mkdirSync(dirname(databaseFile), { recursive: true, mode: privateFolderMode });
  // SQLite would create it readable for everyone. Its files for the log get the same mode as this one.
  closeSync(openSync(databaseFile, 'a', privateFileMode));
  const connection = new DatabaseDriver(databaseFile, { timeout: lockWaitMilliseconds });
  try {
    connection.pragma('journal_mode = WAL');
    // Safe with WAL: a power cut can lose the last transactions, but never damages the file.
    connection.pragma('synchronous = NORMAL');
    connection.pragma('foreign_keys = ON');
    // Without this, `insert or replace` removes rows without running the triggers that protect them.
    connection.pragma('recursive_triggers = ON');
  } catch (error) {
    connection.close();
    // Without room for even an empty file, SQLite only says that it cannot open one.
    const isRefusedNewFile = (error as NodeJS.ErrnoException).code === 'SQLITE_CANTOPEN';
    if (isRefusedNewFile && readDiskState(dirname(databaseFile)) === 'full') {
      throw Object.assign(new Error('The database cannot be opened on a full disk', { cause: error }), {
        code: 'ENOSPC',
      });
    }
    throw error;
  }
  return drizzle(connection, { schema, casing: 'snake_case' });
}

/**
 * Opens the database, or a copy in memory that can only be read when the disk is full. SQLite needs a new file of 32 KB
 * to open a database in WAL mode, also for reading, so without this no page would open after a restart.
 */
export function openDatabaseOrCopy(databaseFile: string): { database: Database; isCopy: boolean } {
  try {
    return { database: openDatabase(databaseFile), isCopy: false };
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    return { database: openCopy(databaseFile), isCopy: true };
  }
}

/** In the container the folder for temporary files is in memory, so it has room when the disk has none. */
function openCopy(databaseFile: string): Database {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-copy-'));
  try {
    const copiedFile = join(directory, 'fleet.sqlite');
    copyFileSync(databaseFile, copiedFile);
    // Has the latest changes when Fleet was cut off before.
    if (existsSync(`${databaseFile}-wal`)) copyFileSync(`${databaseFile}-wal`, `${copiedFile}-wal`);
    const copy = openDatabase(copiedFile);
    copy.$client.pragma('query_only = ON');
    return copy;
  } finally {
    // The open connection keeps the files until it is closed, also when this process is killed.
    rmSync(directory, { recursive: true });
  }
}

export type Database = ReturnType<typeof openDatabase>;

/** What a change works with. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** The database, or the transaction of a change. */
export type Reader = Pick<Database, 'select'>;
