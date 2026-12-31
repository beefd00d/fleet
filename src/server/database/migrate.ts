import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { saveToDisk } from '../saveToDisk';
import type { Database } from './connection';
import { installTriggers, removeTriggers } from './triggers';

export type Connection = Database['$client'];

export const unfinishedBackupEnding = '.unfinished';
const migrationsTable = '__drizzle_migrations';
/** The migrations write this name too. */
const lossEventType = 'database_migrated';
const privateFolderMode = 0o700;
const privateFileMode = 0o600;

export interface MigrationResult {
  applied: number;
  backupFile: string | null;
  /** What a migration could not keep. For the log. */
  losses: string[];
}

/**
 * Brings the database up to date. Only the web process calls this, before it answers its first request.
 * An existing database is copied to `backupDirectory` first.
 */
export async function migrateDatabase(
  database: Database,
  { migrationsDirectory, backupDirectory }: { migrationsDirectory: string; backupDirectory: string },
): Promise<MigrationResult> {
  const connection = database.$client;
  const pending = countPendingMigrations(connection, migrationsDirectory);
  let backupFile: string | null = null;
  const startedAt = Date.now();

  if (pending > 0) {
    if (hasMigrations(connection)) {
      backupFile = await backUpDatabase(connection, backupDirectory, 'before-migration');
    }
    // Changing a table drops and creates it again. With foreign keys on, the drop would delete every row that
    // refers to it, and SQLite ignores this setting inside the transaction that the migrations run in.
    connection.pragma('foreign_keys = OFF');
    try {
      removeTriggers(connection);
      migrate(database, { migrationsFolder: migrationsDirectory, migrationsTable });
      // Drizzle skips a migration that is dated before the last one it applied, without an error.
      const skipped = countPendingMigrations(connection, migrationsDirectory);
      if (skipped > 0) {
        throw new Error(`${skipped} migrations were skipped, because they are older than one that is already applied`);
      }
    } catch (error) {
      // Nothing was changed. Without this, a container that restarts for ever would fill the disk with copies.
      if (backupFile && countPendingMigrations(connection, migrationsDirectory) === pending) {
        rmSync(backupFile);
      }
      throw error;
    } finally {
      connection.pragma('foreign_keys = ON');
    }
  }

  // At every start, so that a database damaged by a migration is refused again after a restart.
  const violations = connection.pragma('foreign_key_check') as unknown[];
  if (violations.length > 0) {
    throw new Error(
      `The database has ${violations.length} rows that refer to missing rows.` +
        (backupFile ? ` The copy from before the migration is ${backupFile}` : ''),
    );
  }
  installTriggers(connection);
  return { applied: pending, backupFile, losses: pending > 0 ? readLosses(connection, startedAt) : [] };
}

const readLosses = (connection: Connection, startedAt: number) =>
  connection
    .prepare<[string, number], { message: string }>('select message from event where type = ? and created_at >= ?')
    .all(lossEventType, startedAt)
    .map(({ message }) => message);

export function countPendingMigrations(connection: Connection, migrationsDirectory: string): number {
  const known = readMigrationFiles({ migrationsFolder: migrationsDirectory });
  if (!hasMigrations(connection)) {
    return known.length;
  }
  const applied = new Set(
    connection
      .prepare<[], { hash: string }>(`select hash from ${migrationsTable}`)
      .all()
      .map(({ hash }) => hash),
  );
  const unknown = applied.size - known.filter(({ hash }) => applied.has(hash)).length;
  if (unknown > 0) {
    throw new Error('The database was made by a newer or different version of Fleet');
  }
  return known.length - applied.size;
}

/**
 * Copies the database while it is in use. A plain copy of the file would miss what is still in the WAL file.
 * The copy gets its name only when it is complete and checked, so that a file with such a name is always a good backup.
 */
export async function backUpDatabase(connection: Connection, backupDirectory: string, reason: string) {
  mkdirSync(backupDirectory, { recursive: true, mode: privateFolderMode });
  const moment = new Date().toISOString().replaceAll(':', '-');
  const backupFile = join(backupDirectory, `${reason}-${moment}.sqlite`);
  const unfinishedFile = `${backupFile}${unfinishedBackupEnding}`;
  try {
    await connection.backup(unfinishedFile);
    chmodSync(unfinishedFile, privateFileMode);
    checkCopy(unfinishedFile);
    renameSync(unfinishedFile, backupFile);
  } catch (error) {
    rmSync(unfinishedFile, { force: true });
    // SQLite leaves this one when the disk is full.
    rmSync(`${unfinishedFile}-journal`, { force: true });
    throw error;
  }
  saveToDisk(backupDirectory);
  return backupFile;
}

function checkCopy(file: string) {
  const copy = new DatabaseDriver(file);
  try {
    // The copy inherits WAL mode, which would leave two more files beside it when it is opened.
    copy.pragma('journal_mode = DELETE');
    const [result] = copy.pragma('integrity_check') as { integrity_check: string }[];
    if (result?.integrity_check !== 'ok') {
      throw new Error(`The copy of the database is damaged: ${result?.integrity_check}`);
    }
  } finally {
    copy.close();
  }
}

export function hasMigrations(connection: Connection): boolean {
  return Boolean(
    connection.prepare(`select 1 from sqlite_master where type = 'table' and name = ?`).get(migrationsTable),
  );
}
