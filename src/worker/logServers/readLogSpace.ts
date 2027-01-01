import { saveLogSpace, type LogUsage } from '../../server/logServers/logSpace';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { readLimitedText } from '../../server/integrations/limitedText';
import type { LogServer } from '../../shared';
import type { FleetTask } from '../tasks/task';

const answerMilliseconds = 10_000;
const mostAnswerBytes = 4 * 1024 * 1024;
const metricsPath = '/store/metrics';

/** Adds up every metric with this name, whatever its labels say. Null when there is none. */
function readMetric(text: string, name: string): number | null {
  const values = text
    .split('\n')
    .filter((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `))
    .map((line) => Number(line.slice(line.lastIndexOf(' ') + 1)));
  if (values.length === 0 || values.some((value) => !Number.isFinite(value) || value < 0)) return null;
  return values.reduce((sum, value) => sum + value, 0);
}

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

async function askServer({ machineId, address, port }: LogServer, readToken: string, signal: AbortSignal) {
  try {
    const response = await fetch(`http://${address}:${port}${metricsPath}`, {
      headers: { Authorization: `Bearer ${readToken}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(answerMilliseconds)]),
    });
    if (response.ok) return readUsage(machineId, await readLimitedText(response, mostAnswerBytes));
    await response.body?.cancel();
  } catch {
    signal.throwIfAborted();
  }
  return null;
}

/** Saves how much space each log server uses. */
export const readLogSpace: FleetTask = async (database, settings, signal) => {
  const servers = readLogServers(database);
  if (!servers) throw new Error('This version of Fleet cannot read its list of log servers');
  if (servers.length === 0) return { skipped: 'There is no log server yet' };
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') throw new Error('The tokens of the log servers cannot be opened');
  const answers = await Promise.all(servers.map((server) => askServer(server, saved.access.readToken, signal)));
  const found = answers.filter((answer) => answer !== null);
  database.transaction((transaction) => saveLogSpace(transaction, found), { behavior: 'immediate' });
  if (found.length < servers.length) {
    const silent = servers.filter((_, index) => answers[index] === null).map(({ address }) => address);
    throw new Error(`${silent.join(' and ')} did not say how much space the logs use`);
  }
  return undefined;
};
