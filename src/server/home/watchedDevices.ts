import { and, desc, eq, or } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { machine, machineAddress } from '../database/schema';
import { directRoute, findRouteIntoHome, type Route } from './homeGateway';

export interface WatchedDevice {
  machineId: string;
  address: string;
  locationId: string | null;
  route: Route;
}

export const outsideHomeProblem =
  'Its address is a private one, and it is not at home. Fleet reaches a device elsewhere only at a public address';

/**
 * What Fleet asks over the network: every network device, and every machine at home without Tailscale, which nothing else watches.
 * One without an address is left out.
 */
export function listWatchedDevices(database: Reader): WatchedDevice[] {
  const targets = database
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.lifecycle, 'active'),
        eq(machine.isCentral, false),
        or(eq(machine.kind, 'network_device'), and(eq(machine.hosting, 'home'), eq(machine.isHomeGateway, false))),
      ),
    )
    .all();
  return targets.flatMap((target) => {
    const addresses = database
      .select({ address: machineAddress.address, scope: machineAddress.scope })
      .from(machineAddress)
      .where(
        and(
          eq(machineAddress.machineId, target.id),
          eq(machineAddress.status, 'active'),
          // Fleet's containers have no IPv6.
          eq(machineAddress.family, 'ipv4'),
        ),
      )
      .orderBy(desc(machineAddress.isPrimary))
      .all();
    const isDevice = target.kind === 'network_device';
    if (!isDevice && addresses.some(({ scope }) => scope === 'tailnet')) return [];
    const inside = addresses.find(({ scope }) => scope === 'lan' || scope === 'private');
    // At home the public address is the one of the router, whichever machine it was entered for.
    const outside = isDevice ? addresses.find(({ scope }) => scope === 'public') : undefined;
    const chosen = target.hosting === 'home' ? (inside ?? outside) : (outside ?? inside);
    if (!chosen) return [];
    let route: Route = directRoute;
    if (chosen === inside) {
      route =
        target.hosting === 'home'
          ? findRouteIntoHome(database, target)
          : { kind: 'blocked', problem: outsideHomeProblem };
    }
    return [{ machineId: target.id, address: chosen.address, locationId: target.locationId, route }];
  });
}
