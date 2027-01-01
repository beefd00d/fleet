import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  centralRoleCode,
  describeAddressPlace,
  formatReservedNames,
  mostLogServers,
  setupItemSchema,
  setupItems,
  type ChangeResult,
  type SetupItem,
  type SetupStatus,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { location, machine, role, setting } from '../database/schema';
import { isDokployReady } from '../dokploy/dokployKeys';
import { isHeartbeatReady } from '../integrations/heartbeatAccess';
import { readIplocateKey } from '../integrations/iplocateAccess';
import { isPorkbunReady, type PorkbunSettings } from '../integrations/porkbunAccess';
import { isTailscaleReady, type TailscaleSettings } from '../integrations/tailscaleAccess';
import { readLogServers } from '../logServers/logServers';
import { readFallbackDatabase } from '../locations/fallbackDatabase';
import { locationColumns } from '../locations/searchLocations';
import type { WebSettings } from '../settings';
import { readCentralDetection } from './centralFacts';
import { listReservedNames } from './reservedNames';

const skippedItemsKey = 'setup_skipped_items';
const skippedItemsSchema = z.array(setupItemSchema);

const readSkippedItems = (database: Reader): SetupItem[] => {
  const row = database.select().from(setting).where(eq(setting.key, skippedItemsKey)).get();
  return row ? skippedItemsSchema.parse(row.value) : [];
};

type SetupSettings = Pick<PorkbunSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'> & TailscaleSettings;

/** Which parts of the first-run setup are done. */
export function readSetupProgress(
  database: Reader,
  settings: SetupSettings,
): { item: SetupItem; status: SetupStatus }[] {
  const skipped = readSkippedItems(database);
  const isDone: Record<SetupItem, boolean> = {
    central_machine: Boolean(
      database.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get(),
    ),
    reserved_names: listReservedNames(database).length > 0,
    tailscale: isTailscaleReady(database, settings),
    porkbun: isPorkbunReady(database, settings),
    dokploy: isDokployReady(database, settings),
    heartbeat: isHeartbeatReady(database, settings),
    log_servers: readLogServers(database)?.length === mostLogServers,
    // It works without a key too, so the owner can also skip it.
    location_lookup: readIplocateKey(settings).state === 'set' || readFallbackDatabase(database) === 'geolite2',
  };
  return setupItems.map((item) => ({
    item,
    status: isDone[item] ? 'done' : skipped.includes(item) ? 'skipped' : 'open',
  }));
}

/** The first-run setup with what the installer already knows. */
export function readSetup(
  database: Database,
  settings: SetupSettings &
    Pick<WebSettings, 'FLEET_CENTRAL_NAME' | 'FLEET_CENTRAL_LOCATION' | 'FLEET_AUDIT_DIRECTORY'>,
) {
  const central = database
    .select({ id: machine.id, name: machine.name, identifier: machine.identifier })
    .from(machine)
    .where(eq(machine.isCentral, true))
    .get();
  return {
    progress: readSetupProgress(database, settings),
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
    reservedNames: formatReservedNames(listReservedNames(database)),
  };
}

export type Setup = ReturnType<typeof readSetup>;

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

export function skipSetupItem(database: Database, item: SetupItem): ChangeResult {
  const value = [...new Set([...readSkippedItems(database), item])];
  database
    .insert(setting)
    .values({ key: skippedItemsKey, value })
    .onConflictDoUpdate({ target: setting.key, set: { value } })
    .run();
  return { ok: true };
}
