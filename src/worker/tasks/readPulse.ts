import { and, eq, isNull } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { machine, snapshot } from '../../server/database/schema';
import { createPulseIntegration, pulseKey, unknownToPulse, type PulseSnapshot } from '../../server/integrations/pulse';
import { readPulseAccess, unreadablePulseProblem } from '../../server/integrations/pulseAccess';
import { saveItems } from '../../server/matching/saveItems';
import { addTraffic } from '../../server/traffic/addTraffic';
import type { FleetTask } from './task';

const bytesPerMegabyte = 1024 ** 2;

const hasSnapshot = (transaction: Transaction, machineId: string) =>
  Boolean(
    transaction
      .select({ id: snapshot.id })
      .from(snapshot)
      .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, pulseKey)))
      .get(),
  );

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

/** Reads all machines of Pulse, finds which each is in Fleet, and saves how busy it is and how much it has sent and received. */
export const readPulse: FleetTask = async (database, settings, signal) => {
  const saved = readPulseAccess(settings);
  if (saved.state === 'missing') return { skipped: 'Pulse is not set up. See Settings > Integrations' };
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
  const fetchedAt = new Date();
  database.transaction(
    (transaction) => {
      const links = saveItems(transaction, { integration: pulseKey, items, seenAt: fetchedAt });
      for (const { machineId, externalId } of links) {
        const current = snapshots.get(externalId);
        // `saveItems` has removed it when the machine is another item now.
        const isSameSource = hasSnapshot(transaction, machineId);
        saveSnapshot(transaction, machineId, current ?? unknownToPulse, fetchedAt);
        if (!current) continue;
        fillMissingSpecs(transaction, machineId, current);
        addTraffic(transaction, { machineId, snapshot: current, isSameSource });
      }
    },
    { behavior: 'immediate' },
  );
  return undefined;
};
