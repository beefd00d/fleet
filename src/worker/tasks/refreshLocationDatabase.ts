import { downloadOnce } from '../locationDatabase';
import type { FleetTask } from './task';

/** Replaces the location database with the one of this month. The old one stays when that fails. */
export const refreshLocationDatabase: FleetTask = async (_database, settings, signal) => {
  if (!settings.FLEET_LOCATION_DATABASE_ADDRESS) return { skipped: 'This copy of Fleet does not download it' };
  await downloadOnce(settings.FLEET_LOCATION_DATABASE_ADDRESS, settings.FLEET_DATA_DIRECTORY, signal);
  return undefined;
};
