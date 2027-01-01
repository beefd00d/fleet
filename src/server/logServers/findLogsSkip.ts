import type { Reader } from '../database/connection';
import { readLogServers } from './logServers';

/** Why a setup does not send the logs of the machine, or null. */
export const findLogsSkip = (database: Reader): string | null =>
  readLogServers(database).length > 0 ? null : 'There are no log servers yet';
