import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';

const lockWaitMilliseconds = 5000;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;

export function openDatabase(databaseFile: string) {
  mkdirSync(dirname(databaseFile), { recursive: true, mode: privateFolderMode });
  // SQLite would create it readable for everyone. Its files for the log get the same mode as this one.
  closeSync(openSync(databaseFile, 'a', privateFileMode));
  const connection = new DatabaseDriver(databaseFile, { timeout: lockWaitMilliseconds });
  connection.pragma('journal_mode = WAL');
  // Safe with WAL: a power cut can lose the last transactions, but never damages the file.
  connection.pragma('synchronous = NORMAL');
  connection.pragma('foreign_keys = ON');
  // Without this, `insert or replace` removes rows without running the triggers that protect them.
  connection.pragma('recursive_triggers = ON');
  return drizzle(connection, { schema, casing: 'snake_case' });
}

export type Database = ReturnType<typeof openDatabase>;

/** What a change works with. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** The database, or the transaction of a change. */
export type Reader = Pick<Database, 'select'>;
