import { eq } from 'drizzle-orm';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { findRoute, type Route } from '../../server/home/homeGateway';
import { outsideHomeProblem } from '../../server/home/watchedDevices';
import { describeAddress } from '../../server/machines/addressScope';
import type { WorkerSettings } from '../../server/settings';
import type { TrueNasAccess } from '../../server/trueNas/trueNasAccess';
import { listTrueNasAddresses } from '../../server/trueNas/trueNasSnapshot';
import { withStreamThroughGateway } from '../home/gatewaySession';
import { TrueNasError, withTrueNas, type TrueNasClient } from './trueNasClient';

function findWay(database: Database, machineId: string, { address }: TrueNasAccess): Route {
  if (!listTrueNasAddresses(database, machineId).includes(address)) {
    return { kind: 'blocked', problem: `${address} is no longer an address of this machine. Choose a different one` };
  }
  const target = database.select({ hosting: machine.hosting }).from(machine).where(eq(machine.id, machineId)).get();
  // From the central machine it would be somebody else's.
  if (describeAddress(address).scope === 'private' && target?.hosting !== 'home') {
    return { kind: 'blocked', problem: outsideHomeProblem };
  }
  return findRoute(database, { machineId, host: address });
}

interface Reaching {
  machineId: string;
  access: TrueNasAccess;
  settings: WorkerSettings;
  signal: AbortSignal;
  secrets?: Iterable<string>;
}

/** Logs in to a TrueNAS system, directly or through the gateway of its home. */
export async function reachTrueNas<Result>(
  database: Database,
  { machineId, access, settings, signal, secrets }: Reaching,
  work: (client: TrueNasClient) => Promise<Result>,
): Promise<Result> {
  const route = findWay(database, machineId, access);
  if (route.kind === 'blocked') throw new TrueNasError('unreachable', route.problem);
  if (route.kind === 'direct') return withTrueNas(access, { signal, ...(secrets && { secrets }) }, work);
  const target = { host: access.address, port: access.port };
  return withStreamThroughGateway(route.gateway, target, { settings, signal }, async ({ stream, findFault }) => {
    try {
      return await withTrueNas(access, { signal, stream, ...(secrets && { secrets }) }, work);
    } catch (error) {
      const fault = error instanceof TrueNasError && error.kind === 'unreachable' ? await findFault() : null;
      throw fault === null ? error : new TrueNasError('unreachable', fault);
    }
  });
}
