import { writeDailySummary } from '../../server/notifications/dailySummary';
import { readTargets } from '../../server/notifications/targets';
import type { FleetTask } from './task';

/** Only writes the message. `sendNotifications` sends it, and tries again when that fails. */
export const sendDailySummary: FleetTask = async (database, settings) => {
  if (readTargets(settings).state === 'missing') return { skipped: 'No address for notifications is set' };
  const hasFindings = database.transaction((transaction) => writeDailySummary(transaction), { behavior: 'immediate' });
  return hasFindings ? undefined : { skipped: 'There was nothing to report' };
};
