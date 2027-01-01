import { sendSignal } from '../../server/integrations/heartbeat';
import { readHeartbeatAddress } from '../../server/integrations/heartbeatAccess';
import { webSocketFileIn } from '../../server/settings';
import type { FleetTask } from '../tasks/task';
import { askWebApp } from './askWebApp';

/**
 * Tells an outside service that Fleet works. That service raises the alarm when the signals stop. Only the worker sends it. The scheduler
 * starts this only after it has written to the database and found room on the disk, and the web app has to answer first. So a signal says
 * that all of these work. Nothing is tried again here: the next minute is soon enough, and the outside service waits for several.
 */
export const sendHeartbeat: FleetTask = async (_database, settings, signal) => {
  const saved = readHeartbeatAddress(settings);
  if (saved.state === 'missing') return;
  if (saved.state === 'unreadable') throw new Error('The address for the heartbeat cannot be opened. Enter it again');
  const webProblem = await askWebApp(webSocketFileIn(settings.FLEET_DATA_DIRECTORY), signal);
  if (webProblem !== null) throw new Error(`${webProblem}, so no heartbeat was sent`);
  const problem = await sendSignal(saved.address, signal);
  if (problem !== null) throw new Error(problem);
};
