import { readSavedAudit } from '../../server/detection/savedAudit';
import type { Database } from '../../server/database/connection';
import { judgeSending } from '../../server/logServers/readLogDelivery';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { requestTask } from '../../server/schedules/schedules';
import type { WorkerSettings } from '../../server/settings';
import { readCentralAudit } from '../../server/setup/centralFacts';
import { parseAudit, type LogServer } from '../../shared';

/** The last answer of fleet-audit on the Fleet host, or null. A full check says why there is none. */
function readNewAudit(directory: string) {
  try {
    const { audit, seenAt } = readCentralAudit(directory);
    const parsed = parseAudit(audit);
    return parsed && { audit: parsed, seenAt };
  } catch {
    return null;
  }
}

/**
 * Asks for a full check of the Fleet host when its audit says something new about where it sends its logs. On other machines a job sets that
 * up, and a check follows each job. Here `install.sh` does it, which tells Fleet nothing, and the next full check can be hours away.
 */
export function checkFleetHostAgain(
  database: Database,
  { FLEET_AUDIT_DIRECTORY: directory }: WorkerSettings,
  servers: readonly LogServer[],
) {
  const host = listCheckedMachines(database).find(({ isCentral }) => isCentral);
  const found = host && directory ? readNewAudit(directory) : null;
  if (!host || !found) return;
  const saved = readSavedAudit(database, host.id);
  if (saved && saved.seenAt >= found.seenAt) return;
  if (judgeSending(saved?.audit, servers) === judgeSending(found.audit, servers)) return;
  requestTask(database, { taskKey: 'full_check', machineId: host.id, actor: 'fleet' });
}
