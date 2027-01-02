import { sendSignal } from '../../server/integrations/heartbeat';
import { readHeartbeatAddress } from '../../server/integrations/heartbeatAccess';
import { webSocketFileIn } from '../../server/settings';
import { withheldEnding } from '../../shared/webHealth';
import type { FleetTask } from '../tasks/task';
import { askWebApp } from './askWebApp';

/**
 * Tells an external service that Fleet works. That service raises the alarm when the signals stop. Only the worker sends it. The scheduler
 * starts this only after it has written to the database and found room on the disk, and the web app has to answer first. So a signal says
 * that all of these work. Nothing is tried again here: the next minute is soon enough, and the external service waits for several.
 */
export const sendHeartbeat: FleetTask = async (_database, settings, signal) => {
  const saved = readHeartbeatAddress(settings);
  if (saved.state === 'missing') return { isNotSetUp: true };
  if (saved.state === 'unreadable') throw new Error('The heartbeat ping URL cannot be decrypted. Enter it again');
  // An older compose.yaml does not share the folder. An alarm without end would be worse than a weaker check, which the card tells.
  if (settings.FLEET_SOCKET_DIRECTORY) {
    const webProblem = await askWebApp(webSocketFileIn(settings.FLEET_SOCKET_DIRECTORY), signal);
    if (webProblem !== null) throw new Error(`${webProblem}${withheldEnding}`);
  }
  const problem = await sendSignal(saved.address, signal);
  if (problem !== null) throw new Error(problem);
  return undefined;
};
