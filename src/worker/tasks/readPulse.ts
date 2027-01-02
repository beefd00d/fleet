import { and, eq, isNull } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { machine, snapshot } from '../../server/database/schema';
import {
  createPulseIntegration,
  pulseKey,
  PulseError,
  unknownToPulse,
  type PulseSnapshot,
} from '../../server/integrations/pulse';
import { readPulseAccess, unreadablePulseProblem } from '../../server/integrations/pulseAccess';
import { readContainersOfPulse, type PulseContainers } from '../../server/integrations/pulseContainers';
import { readTrueNasOfPulse } from '../../server/integrations/pulseTrueNas';
import { describeError, writeLog } from '../../server/log';
import { saveItems } from '../../server/matching/saveItems';
import { saveContainers } from '../../server/services/containerReadings';
import { addTraffic } from '../../server/traffic/addTraffic';
import { judgeTrueNasOfPulse } from '../../server/trueNas/trueNasReading';
import { listTrueNasMachines } from '../../server/trueNas/trueNasSnapshot';
import { readPulseTrueNas, type PulseAccess, type PulseTrueNas } from '../../shared';
import type { FleetTask } from './task';

const bytesPerMegabyte = 1024 ** 2;

const findSnapshot = (transaction: Transaction, machineId: string) =>
  transaction
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, pulseKey)))
    .get();

function saveSnapshot(transaction: Transaction, machineId: string, payload: PulseSnapshot, fetchedAt: Date) {
  transaction
    .insert(snapshot)
    // Every part of it is JSON.
    .values({ machineId, integration: pulseKey, payload: { ...payload }, fetchedAt })
    .onConflictDoUpdate({
      target: [snapshot.machineId, snapshot.integration],
      set: { payload: { ...payload }, fetchedAt },
    })
    .run();
}

/** Only for a machine that Fleet has not looked at itself, which knows more. */
function fillMissingSpecs(transaction: Transaction, machineId: string, { threads, memoryTotalBytes }: PulseSnapshot) {
  const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || target.specsSource !== 'none') return;
  const ramMb = memoryTotalBytes === null ? null : Math.round(memoryTotalBytes / bytesPerMegabyte);
  if (target.threads === (threads ?? target.threads) && target.ramMb === (ramMb ?? target.ramMb)) return;
  transaction
    .update(machine)
    // `updatedAt` stays, because a form that the owner has open would otherwise be refused.
    .set({ threads: threads ?? target.threads, ramMb: ramMb ?? target.ramMb, updatedAt: target.updatedAt })
    .where(and(eq(machine.id, machineId), isNull(machine.specsDetectedAt)))
    .run();
}

/** Pools, disks and more. Without them the rest of Pulse still counts, and what was read before stays and gets old. */
async function readTrueNasParts(access: PulseAccess, signal: AbortSignal): Promise<Map<string, PulseTrueNas>> {
  try {
    return await readTrueNasOfPulse(access, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof PulseError)) throw error;
    writeLog('error', 'Pulse did not report the state of the TrueNAS systems', { error: describeError(error) });
    return new Map();
  }
}

/** They are many, and the use of all machines waits for them. */
const containersMilliseconds = 20_000;

let lastContainersProblem: string | null = null;

/** As with the parts of TrueNAS: what was read before stays and gets old. A lasting problem is in the log once and not with every poll. */
async function readContainers(access: PulseAccess, signal: AbortSignal): Promise<Map<string, PulseContainers>> {
  const limit = AbortSignal.timeout(containersMilliseconds);
  try {
    const containers = await readContainersOfPulse(access, AbortSignal.any([signal, limit]));
    lastContainersProblem = null;
    return containers;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof PulseError) && !limit.aborted) throw error;
    const problem = limit.aborted ? 'The list took too long' : describeError(error);
    if (problem !== lastContainersProblem)
      writeLog('error', 'Pulse did not report which containers run', { error: problem });
    lastContainersProblem = problem;
    return new Map();
  }
}

const readMachines: FleetTask = async (database, settings, signal) => {
  const saved = readPulseAccess(settings);
  if (saved.state === 'missing') return { skipped: 'Pulse is not set up. Connect it in Settings > Integrations' };
  if (saved.state === 'unreadable') throw new Error(unreadablePulseProblem);

  const pulse = createPulseIntegration(saved.access);
  const health = await pulse.health(signal);
  if (!health.isWorking) throw new Error(health.problem);
  const items = await pulse.listExternal(signal);
  const snapshots = new Map(
    await Promise.all(
      items.map(async ({ externalId }) => [externalId, await pulse.fetchSnapshot(externalId, signal)] as const),
    ),
  );
  const trueNasSystems = new Set(listTrueNasMachines(database).map(({ id }) => id));
  const trueNasParts = trueNasSystems.size > 0 ? await readTrueNasParts(saved.access, signal) : new Map();
  const containers = await readContainers(saved.access, signal);
  const fetchedAt = new Date();
  database.transaction(
    (transaction) => {
      const links = saveItems(transaction, { integration: pulseKey, items, seenAt: fetchedAt });
      for (const { machineId, externalId } of links) {
        const current = snapshots.get(externalId);
        // `saveItems` has removed it when the machine is another item now.
        const before = findSnapshot(transaction, machineId);
        const isTrueNas = trueNasSystems.has(machineId);
        const trueNas = isTrueNas ? (trueNasParts.get(externalId) ?? readPulseTrueNas(before?.payload)) : null;
        saveSnapshot(transaction, machineId, { ...(current ?? unknownToPulse), trueNas }, fetchedAt);
        // The old ones were of another item, or Pulse knows nothing of Docker there any more.
        const found = containers.get(externalId);
        if (found || !before) saveContainers(transaction, machineId, found ?? null);
        if (!current) continue;
        fillMissingSpecs(transaction, machineId, current);
        addTraffic(transaction, { machineId, snapshot: current, isSameSource: before !== undefined });
      }
    },
    { behavior: 'immediate' },
  );
  return undefined;
};

/** Reads all machines of Pulse, finds which each is in Fleet, and saves how busy it is and how much it has sent and received. */
export const readPulse: FleetTask = async (database, settings, signal, ...rest) => {
  try {
    return await readMachines(database, settings, signal, ...rest);
  } finally {
    // Also without an answer, because the checks of TrueNAS must then become unknown.
    if (!signal.aborted) {
      database.transaction((transaction) => judgeTrueNasOfPulse(transaction, settings, new Date()), {
        behavior: 'immediate',
      });
    }
  }
};
