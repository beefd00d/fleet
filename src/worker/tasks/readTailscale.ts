import { and, eq } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { snapshot } from '../../server/database/schema';
import { readTailscaleClient, unreadableClientProblem } from '../../server/integrations/tailscaleAccess';
import {
  createTailscaleIntegration,
  tailscaleKey,
  tailscaleSnapshotSchema,
  type TailscaleSnapshot,
} from '../../server/integrations/tailscaleDevices';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { saveItems } from '../../server/matching/saveItems';
import { requestTask } from '../../server/schedules/schedules';
import type { FleetTask } from './task';

const isSnapshotOf = (machineId: string) =>
  and(eq(snapshot.machineId, machineId), eq(snapshot.integration, tailscaleKey));

function readSnapshot(transaction: Transaction, machineId: string) {
  const row = transaction.select().from(snapshot).where(isSnapshotOf(machineId)).get();
  const { data } = tailscaleSnapshotSchema.safeParse(row?.payload);
  return row && data ? { ...data, fetchedAt: row.fetchedAt } : null;
}

function saveSnapshot(transaction: Transaction, machineId: string, payload: TailscaleSnapshot, fetchedAt: Date) {
  transaction
    .insert(snapshot)
    .values({ machineId, integration: tailscaleKey, payload, fetchedAt })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: { payload, fetchedAt } })
    .run();
}

const describeRemoved = ({ fetchedAt, ...before }: TailscaleSnapshot & { fetchedAt: Date }): TailscaleSnapshot => ({
  ...before,
  isOnline: false,
  isRemoved: true,
  keyExpiresAt: null,
  lastSeenAt: before.isOnline ? fetchedAt.toISOString() : before.lastSeenAt,
});

/** Reads the devices of the tailnet, finds the machine of each, and saves which of them are online. */
export const readTailscale: FleetTask = async (database, settings, signal) => {
  const saved = readTailscaleClient(settings);
  if (saved.state === 'missing') {
    return { skipped: 'Tailscale is not set up. Enter its OAuth client in Settings > Integrations' };
  }
  if (saved.state === 'unreadable') throw new Error(unreadableClientProblem);

  const tailscale = createTailscaleIntegration({ address: settings.FLEET_TAILSCALE_ADDRESS, client: saved.client });
  const health = await tailscale.health(signal);
  if (!health.isWorking) throw new Error(health.problem);
  const items = await tailscale.listExternal(signal);
  const snapshots = new Map(
    await Promise.all(
      items.map(async ({ externalId }) => [externalId, await tailscale.fetchSnapshot(externalId, signal)] as const),
    ),
  );
  const fetchedAt = new Date();
  database.transaction(
    (transaction) => {
      const checked = new Set(listCheckedMachines(transaction).map(({ id }) => id));
      // Read first, because a machine that gets another device loses what was known about the old one.
      const wasOnline = new Map([...checked].map((id) => [id, readSnapshot(transaction, id)?.isOnline]));
      const links = saveItems(transaction, { integration: tailscaleKey, items, seenAt: fetchedAt });
      for (const { machineId, externalId, matchMethod } of links) {
        const current = snapshots.get(externalId);
        const before = readSnapshot(transaction, machineId);
        const payload = current ?? (before && describeRemoved(before));
        if (payload) saveSnapshot(transaction, machineId, payload, fetchedAt);
        const earlier = wasOnline.get(machineId);
        // Nothing is known after the owner has linked it: that can be a new installation.
        const wasAway = earlier === undefined ? matchMethod === 'manual' : earlier !== true;
        // Somebody can have changed the machine while it was away.
        if (current?.isOnline && wasAway && checked.has(machineId)) {
          requestTask(transaction, { taskKey: 'full_check', machineId, actor: 'fleet' });
        }
      }
    },
    { behavior: 'immediate' },
  );
  return undefined;
};
