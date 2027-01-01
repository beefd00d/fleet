import { and, eq, ne } from 'drizzle-orm';
import type { Database } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { listBusyMachines, listCheckedMachines } from '../../server/machines/checkedMachines';
import { normalizeAddress } from '../../server/machines/addressScope';
import type { WorkerSettings } from '../../server/settings';
import { canLogInAlone, findWayIn } from '../../server/ssh/access';
import { createCentralPlace } from './centralPlace';
import { PlaceProblem, type Place } from './place';
import { createRemotePlace } from './remotePlace';

export interface OpenPlaces {
  central: Place;
  /** Every machine that was asked for, and the central one. */
  get: (machineId: string) => Place | undefined;
  close: () => void;
}

/** A place that cannot be used now. It still counts as one, so the results say why it is silent, unless it stays so until the owner does something. */
const closedPlace = (
  place: Pick<Place, 'machineId' | 'name' | 'ownAddresses'>,
  problem: string,
  isLasting = false,
): Place => ({
  ...place,
  resolve: () => Promise.reject(new PlaceProblem(problem, isLasting)),
  ask: () => Promise.reject(new PlaceProblem(problem, isLasting)),
  close: () => undefined,
});

/** Null while the machine that Fleet runs on is not registered, because every result belongs to a machine. */
export function openPlaces(
  database: Database,
  machineIds: ReadonlySet<string>,
  settings: WorkerSettings,
): OpenPlaces | null {
  const checked = new Set(listCheckedMachines(database).map(({ id }) => id));
  const busy = listBusyMachines(database);
  const describe = (target: typeof machine.$inferSelect) => ({
    machineId: target.id,
    name: target.name ?? 'A machine without a name',
    ownAddresses: new Set(
      database
        .select({ address: machineAddress.address })
        .from(machineAddress)
        // One that is missing can belong to another machine by now.
        .where(and(eq(machineAddress.machineId, target.id), ne(machineAddress.status, 'missing')))
        .all()
        .map(({ address }) => normalizeAddress(address)),
    ),
  });
  const open = (target: typeof machine.$inferSelect): Place => {
    const described = describe(target);
    const access = findWayIn(database, target.id, settings.FLEET_ADMIN_USER);
    if (!checked.has(target.id)) return closedPlace(described, 'Fleet does not check this machine any more', true);
    if (busy.has(target.id)) return closedPlace(described, 'A job is running on this machine');
    if (!access?.hostKey || !canLogInAlone(database, target.id, settings.FLEET_ADMIN_USER)) {
      return closedPlace(described, 'Fleet has no login that works there', access?.status !== 'unreachable');
    }
    if (access.route.kind === 'blocked') return closedPlace(described, access.route.problem);
    return createRemotePlace(described, access, { database, settings });
  };
  const machines = database.select().from(machine).all();
  const centralMachine = machines.find(({ isCentral }) => isCentral);
  if (!centralMachine) return null;
  const central = createCentralPlace(describe(centralMachine));
  const places = new Map<string, Place>([[central.machineId, central]]);
  for (const target of machines) {
    if (machineIds.has(target.id) && !target.isCentral) places.set(target.id, open(target));
  }
  return {
    central,
    get: (machineId) => places.get(machineId),
    close: () => places.forEach((place) => place.close()),
  };
}
