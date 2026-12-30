import { databaseFileIn, getWebSettings } from '../settings';
import { openDatabase, type Database } from './connection';

let database: Database | undefined;

/** The connection of the running web process. The worker opens its own. */
export function getDatabase(): Database {
  return (database ??= openDatabase(databaseFileIn(getWebSettings().FLEET_DATA_DIRECTORY)));
}
