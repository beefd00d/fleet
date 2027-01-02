import { sendSignal } from '../../server/integrations/heartbeat';
import { readHeartbeatAddress } from '../../server/integrations/heartbeatAccess';
import type { FleetTask } from '../tasks/task';

/**
 * Tells an outside service that Fleet works. That service raises the alarm when the signals stop. Only the worker sends it, and the scheduler
 * starts this only after it has written to the database and found room on the disk, so a signal also says that these work.
 */
export const sendHeartbeat: FleetTask = async (_database, settings, signal) => {
  const saved = readHeartbeatAddress(settings);
  if (saved.state === 'missing') return { isNotSetUp: true };
  if (saved.state === 'unreadable') throw new Error('The address for the heartbeat cannot be opened. Enter it again');
  const problem = await sendSignal(saved.address, signal);
  if (problem !== null) throw new Error(problem);
  return undefined;
};
