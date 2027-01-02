import { saveLogSpace, type LogUsage } from '../../server/logServers/logSpace';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import type { FleetTask } from '../tasks/task';
import { askMetrics, readMetric } from './storeMetrics';

export function readUsage(machineId: string, text: string): LogUsage | null {
  const usedBytes = readMetric(text, 'vl_data_size_bytes');
  const limitBytes = readMetric(text, 'vl_max_disk_space_usage_bytes');
  const freeBytes = readMetric(text, 'vl_free_disk_space_bytes');
  const days = readMetric(text, 'vl_partitions');
  const readOnly = readMetric(text, 'vl_storage_is_read_only');
  if (usedBytes === null || limitBytes === null || freeBytes === null || days === null || readOnly === null)
    return null;
  return { machineId, usedBytes, limitBytes, freeBytes, days: Math.floor(days), isReadOnly: readOnly > 0 };
}

/** Saves how much space each log server uses. */
export const readLogSpace: FleetTask = async (database, settings, signal) => {
  const servers = readLogServers(database);
  if (!servers) throw new Error('This version of Fleet cannot read its list of log servers');
  if (servers.length === 0) return { skipped: 'There is no log server yet' };
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') throw new Error('The log server tokens cannot be decrypted');
  const answers = await Promise.all(
    servers.map(async (server) => {
      const metrics = await askMetrics(server, saved.access.readToken, signal);
      return metrics === null ? null : readUsage(server.machineId, metrics);
    }),
  );
  const found = answers.filter((answer) => answer !== null);
  database.transaction((transaction) => saveLogSpace(transaction, found), { behavior: 'immediate' });
  if (found.length < servers.length) {
    const silent = servers.filter((_, index) => answers[index] === null).map(({ address }) => address);
    throw new Error(`${silent.join(' and ')} did not report how much space the logs use`);
  }
  return undefined;
};
