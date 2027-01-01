import { isGeoLiteInUse, renewPlaces } from '../../server/locations/fallbackDatabase';
import { refreshDbIp } from '../locationDatabase';
import type { FleetTask } from './task';

/** Replaces the location database with the one of this month. The old one stays when that fails. */
export const refreshLocationDatabase: FleetTask = async (database, settings, signal) => {
  if (!settings.FLEET_LOCATION_DATABASE_ADDRESS) return { skipped: 'This copy of Fleet does not download it' };
  if (isGeoLiteInUse(database, settings)) return { skipped: 'The owner chose GeoLite2 of MaxMind' };
  await refreshDbIp(database, settings, settings.FLEET_LOCATION_DATABASE_ADDRESS, signal);
  renewPlaces(database, settings);
  return undefined;
};
