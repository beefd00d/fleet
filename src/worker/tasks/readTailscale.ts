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

/** Gives what was known before, or null. */
function replaceSnapshot(
  transaction: Transaction,
  machineId: string,
  { current, fetchedAt }: { current: TailscaleSnapshot | null; fetchedAt: Date },
): TailscaleSnapshot | null {
  const row = transaction.select({ payload: snapshot.payload }).from(snapshot).where(isSnapshotOf(machineId)).get();
  const before = tailscaleSnapshotSchema.safeParse(row?.payload).data ?? null;
  const payload =
    current ??
    (before && ({ ...before, isOnline: false, isRemoved: true, keyExpiresAt: null } satisfies TailscaleSnapshot));
  if (payload) {
    transaction
      .insert(snapshot)
      .values({ machineId, integration: tailscaleKey, payload, fetchedAt })
      .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: { payload, fetchedAt } })
      .run();
  }
  return before;
}

/** Reads the devices of the tailnet, finds the machine of each, and saves which of them are online. */
export const readTailscale: FleetTask = async (database, settings, signal) => {
  const saved = readTailscaleClient(settings);
  if (saved.state === 'missing') {
    return { skipped: 'Tailscale is not set up. Enter its client in Settings > Integrations' };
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
      const links = saveItems(transaction, { integration: tailscaleKey, items, seenAt: fetchedAt });
      for (const { machineId, externalId } of links) {
        const current = snapshots.get(externalId) ?? null;
        const before = replaceSnapshot(transaction, machineId, { current, fetchedAt });
        // Somebody can have changed the machine while it was away.
        if (before?.isOnline === false && current?.isOnline && checked.has(machineId)) {
          requestTask(transaction, { taskKey: 'full_check', machineId, actor: 'fleet' });
        }
      }
    },
    { behavior: 'immediate' },
  );
  return undefined;
};
