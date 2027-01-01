import { isDiskFull } from '../disk';
import { writeLog } from '../log';
import { databaseFileIn, getWebSettings } from '../settings';
import { followSavedTimezone } from '../timezone';
import { openDatabase, openDatabaseOrCopy, type Database } from './connection';

let database: Database | undefined;
let copy: Database | undefined;

/**
 * The connection of the running web process. The worker opens its own. While the disk is too full to open the database,
 * this gives a copy that can only be read, and tries again each time.
 */
export function getDatabase(): Database {
  if (database) return database;
  const databaseFile = databaseFileIn(getWebSettings().FLEET_DATA_DIRECTORY);
  if (!copy) {
    const opened = openDatabaseOrCopy(databaseFile);
    followSavedTimezone(opened.database);
    if (!opened.isCopy) return (database = opened.database);
    writeLog('warning', 'The disk is full, so Fleet shows a copy of its database and saves nothing');
    return (copy = opened.database);
  }
  try {
    database = openDatabase(databaseFile);
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    return copy;
  }
  followSavedTimezone(database);
  // Not closed here, because a request may still be reading from it.
  copy = undefined;
  writeLog('info', 'The disk has room again, so Fleet saves changes again');
  return database;
}

/** SQLite refuses a change of the copy with an error that does not mention the disk. */
export const isReadingFromCopy = () => Boolean(copy);
