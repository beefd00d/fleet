import { isIP } from 'node:net';
import type { Database } from '../../server/database/connection';
import { dokployReadAccess, readDokployPlace } from '../../server/dokploy/dokployAccess';
import {
  connectToDokploy,
  DokployError,
  type DokployService,
  type ListedServer,
} from '../../server/integrations/dokploy';
import { writeLog } from '../../server/log';
import { saveItems } from '../../server/matching/saveItems';
import {
  dokployKey,
  notConnectedProblem,
  saveDokployList,
  saveDokployPlace,
} from '../../server/services/saveDokployServices';
import type { DokployAccess } from '../../shared';
import type { FleetTask } from '../tasks/task';

const hourMilliseconds = 3_600_000;
/** A service whose answer Fleet cannot read must not take the turn of the others each time. */
const pauseAfterFailure = 10 * 60_000;
/** For all questions about single services in one run, so that a slow Dokploy does not hold up the next list. */
const placesMilliseconds = 40_000;
const questionsAtOnce = 4;
/** Of those that were asked before. In half an hour every one gets its turn, when Dokploy is read each minute. */
const shareOfOld = 30;
const fewestOld = 20;

/** When the last question about a service failed. Of each database by itself, which matters only to the tests. */
const failuresOf = new WeakMap<Database, Map<string, number>>();
function readFailures(database: Database) {
  const failures = failuresOf.get(database) ?? new Map<string, number>();
  failuresOf.set(database, failures);
  return failures;
}

const immediate = { behavior: 'immediate' } as const;

/** A server that is in Dokploy and no machine in Fleet waits on the page Discovered. */
const describeServer = ({ serverId, name, ipAddress }: ListedServer) => ({
  externalId: serverId,
  name: name.toLowerCase(),
  addresses: isIP(ipAddress) > 0 ? [ipAddress] : [],
  details: { 'In Dokploy': 'A server for apps' },
});

interface Places {
  access: DokployAccess;
  services: DokployService[];
  servers: ListedServer[];
  panelAddress: string | null;
  signal: AbortSignal;
}

/** Each is saved by itself, so that what was answered counts also when Dokploy stops in the middle. */
async function readPlaces(database: Database, { access, services, servers, panelAddress, signal }: Places) {
  // Without repetitions: the next run asks again.
  const dokploy = connectToDokploy(access, signal, []);
  const failures = readFailures(database);
  const end = Date.now() + placesMilliseconds;
  const waiting = [...services];
  let isAway = false;
  const askNext = async (): Promise<void> => {
    const listed = waiting.shift();
    if (!listed || isAway || Date.now() > end) return;
    try {
      const askedAt = new Date();
      const place = await dokploy.readPlace(listed);
      failures.delete(listed.id);
      if (place.unreadable > 0) {
        const details = { service: listed.id, domains: place.unreadable };
        writeLog('warning', 'Fleet left out domains of a service in Dokploy that it cannot read', details);
      }
      database.transaction(
        (transaction) => saveDokployPlace(transaction, { listed, place, panelAddress, servers, askedAt }),
        immediate,
      );
    } catch (error) {
      if (!(error instanceof DokployError)) throw error;
      if (error.status === null && !(await isAnswering())) {
        isAway = true;
        return;
      }
      // One that was deleted since is not in the next list.
      if (!error.isGone) {
        failures.set(listed.id, Date.now());
        writeLog('warning', 'Dokploy did not report where a service runs', {
          service: listed.id,
          error: error.message,
        });
      }
    }
    await askNext();
  };
  const isAnswering = () =>
    dokploy.listServers().then(
      () => true,
      () => false,
    );
  await Promise.all(Array.from({ length: questionsAtOnce }, askNext));
}

/**
 * Reads what Dokploy runs and where. The list of all services comes each time, and where one runs and its names at most once an hour: that
 * answer has the secrets of the app in it, which the client throws away.
 */
export const readDokploy: FleetTask = async (database, settings, signal) => {
  const saved = dokployReadAccess.read(settings);
  if (saved.state === 'missing') return { skipped: notConnectedProblem };
  if (saved.state === 'unreadable') throw new Error("Dokploy's read-only key cannot be decrypted. Enter it again");

  const { access } = saved;
  const panelAddress = readDokployPlace(settings)?.panelAddress ?? null;
  const dokploy = connectToDokploy(access, signal);
  const { servers, unreadable: unreadableServers } = await dokploy.listServers();
  const { services, unreadable } = await dokploy.listServices();
  const seenAt = new Date();
  const { unknown, old } = database.transaction((transaction) => {
    // It takes what is not listed for gone.
    if (unreadableServers === 0) {
      saveItems(transaction, { integration: dokployKey, items: servers.map(describeServer), seenAt });
    }
    const askedBefore = new Date(seenAt.getTime() - hourMilliseconds);
    return saveDokployList(transaction, { services, unreadable, panelAddress, servers, seenAt }, askedBefore);
  }, immediate);

  const failures = readFailures(database);
  const listed = new Set(services.map(({ id }) => id));
  for (const id of failures.keys()) if (!listed.has(id)) failures.delete(id);
  const mayAsk = ({ id }: DokployService) => (failures.get(id) ?? 0) + pauseAfterFailure <= Date.now();
  const mostOld = Math.max(fewestOld, Math.ceil(services.length / shareOfOld));
  const due = [...unknown.filter(mayAsk), ...old.filter(mayAsk).slice(0, mostOld)];
  await readPlaces(database, { access, services: due, servers, panelAddress, signal });
  return undefined;
};
