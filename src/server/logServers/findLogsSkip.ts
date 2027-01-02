import type { Reader } from '../database/connection';
import { noLogServers, readLogServers } from './logServers';

/** Why a setup does not send the logs of the machine, or null. */
export function findLogsSkip(database: Reader): string | null {
  const servers = readLogServers(database);
  if (!servers) return 'This version of Fleet cannot read its list of log servers';
  return servers.length > 0 ? null : noLogServers;
}
