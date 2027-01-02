import { and, eq, inArray } from 'drizzle-orm';
import { fleetSshPort } from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress, sshAccess } from '../database/schema';
import { describeAddress } from '../machines/addressScope';

/** The login that everything behind a home gateway goes through. */
export interface Gateway {
  machineId: string;
  name: string;
  /** Its address on the tailnet. */
  host: string;
  port: number;
  username: string;
  hostKey: string;
}

/** How Fleet gets to an address. The same private address can be in two homes, so it means nothing without the home. */
export type Route = { kind: 'direct' } | { kind: 'gateway'; gateway: Gateway } | { kind: 'blocked'; problem: string };

export const directRoute: Route = { kind: 'direct' };
const blocked = (problem: string): Route => ({ kind: 'blocked', problem });

type Home = Pick<typeof machine.$inferSelect, 'locationId'>;

/** One location is one home. */
const findGatewayMachine = (database: Reader, { locationId }: Home) =>
  locationId === null
    ? undefined
    : database
        .select()
        .from(machine)
        .where(and(eq(machine.isHomeGateway, true), eq(machine.hosting, 'home'), eq(machine.locationId, locationId)))
        .get();

/** The machine that is the gateway of this home already, other than this one. */
export function findOtherGateway(database: Reader, { id, locationId }: Home & { id: string }) {
  const found = findGatewayMachine(database, { locationId });
  return found?.id === id ? undefined : found;
}

const nameOf = ({ name }: { name: string | null }) => name ?? 'a machine without a name';

/** Whether Fleet reaches the second machine through the first. */
export function isHomeGatewayOf(database: Reader, gatewayId: string, machineId: string): boolean {
  const found = database.select().from(machine).where(eq(machine.id, machineId)).get();
  return found?.hosting === 'home' && findOtherGateway(database, found)?.id === gatewayId;
}

/** How Fleet gets into a home: through its gateway, or directly when Fleet itself runs there. */
export function findRouteIntoHome(database: Reader, home: Home): Route {
  const gateway = findGatewayMachine(database, home);
  if (!gateway) {
    return blocked(
      'No machine at this home is the home gateway, so Fleet cannot reach a private address there. Set up a machine with ' +
        'Tailscale at the same location first, and turn on "Home gateway" on its page',
    );
  }
  if (gateway.isCentral) return directRoute;
  const name = nameOf(gateway);
  const ways = database
    .select({ access: sshAccess })
    .from(sshAccess)
    .innerJoin(
      machineAddress,
      and(eq(machineAddress.machineId, sshAccess.machineId), eq(machineAddress.address, sshAccess.host)),
    )
    .where(
      and(
        eq(sshAccess.machineId, gateway.id),
        eq(sshAccess.port, fleetSshPort),
        eq(sshAccess.method, 'fleet_key'),
        inArray(sshAccess.status, ['working', 'unreachable', 'host_key_changed']),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .all()
    .map(({ access }) => access);
  // An address from before the gateway joined again can still be on the list, and only the row of the current one works.
  const way = ways.find(({ status }) => status === 'working') ?? ways.find(({ status }) => status === 'unreachable');
  if (way?.hostKey) {
    const { host, port, username, hostKey } = way;
    return { kind: 'gateway', gateway: { machineId: gateway.id, name, host, port, username, hostKey } };
  }
  return blocked(
    ways.length > 0
      ? `The fingerprint of the home gateway ${name} has changed, so Fleet does not connect through it. Run the setup of ${name} again first`
      : `Fleet has no login of its own on the home gateway ${name}. Set up ${name} with Fleet first`,
  );
}

/**
 * How Fleet gets to one address of a machine. A private address of a home is never asked directly, because from the central
 * machine it would be somebody else's.
 */
export function findRoute(database: Reader, { machineId, host }: { machineId: string; host: string }): Route {
  if (describeAddress(host).scope !== 'private') return directRoute;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (target?.hosting !== 'home') return directRoute;
  if (target.isHomeGateway) {
    return target.isCentral
      ? directRoute
      : blocked('This machine is the home gateway itself, so Fleet reaches it only at its Tailscale address');
  }
  return findRouteIntoHome(database, target);
}
