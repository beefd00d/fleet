import { desc, eq } from 'drizzle-orm';
import { centralRoleCode, describeAddressPlace } from '../../shared';
import type { Reader } from '../database/connection';
import { location, machine, role } from '../database/schema';
import { locationColumns } from '../locations/searchLocations';
import type { WebSettings } from '../settings';
import { readCentralDetection } from './centralFacts';

type InstallerSettings = Pick<WebSettings, 'FLEET_CENTRAL_NAME' | 'FLEET_CENTRAL_LOCATION' | 'FLEET_AUDIT_DIRECTORY'>;

/** The machine that Fleet runs on when it is registered, else what the installer knows about it. */
export function readCentralRegistration(database: Reader, settings: InstallerSettings) {
  const central = database
    .select({ id: machine.id, name: machine.name, identifier: machine.identifier })
    .from(machine)
    .where(eq(machine.isCentral, true))
    .get();
  return {
    central: central ?? null,
    managementRoleId:
      database.select({ id: role.id }).from(role).where(eq(role.code, centralRoleCode)).get()?.id ?? null,
    installer: {
      name: settings.FLEET_CENTRAL_NAME ?? null,
      location: central ? null : findInstallerLocation(database, settings.FLEET_CENTRAL_LOCATION),
      addresses: central
        ? []
        : (readCentralDetection(settings.FLEET_AUDIT_DIRECTORY)?.detection.addresses?.found ?? []).map(
            ({ address, family, scope, interface: networkInterface, evidence }) => ({
              address,
              family,
              scope,
              place: describeAddressPlace({ scope, networkInterface, evidence }).text,
            }),
          ),
    },
  };
}

export type CentralRegistration = ReturnType<typeof readCentralRegistration>;

/** The installer knows only the code, which several countries use. A hosting city is a good guess, and others are not. */
function findInstallerLocation(database: Reader, code: string | undefined) {
  if (!code) return null;
  const places = database
    .select(locationColumns)
    .from(location)
    .where(eq(location.code, code))
    .orderBy(desc(location.inUse), desc(location.common))
    .all();
  const [first] = places;
  return first && (places.length === 1 || first.common || first.inUse) ? first : null;
}
