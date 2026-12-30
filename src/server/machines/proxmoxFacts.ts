import { and, eq } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { snapshot } from '../database/schema';
import { formatMoment } from '../formatMoment';

/** The name in the tables `snapshot` and `integration_link`. */
export const proxmoxIntegration = 'proxmox';

/** What a Proxmox node said about itself the last time. */
export interface ProxmoxFacts {
  name: string;
  version: string;
  inCluster: boolean;
  storage: { name: string; type: string; isActive: boolean; sizeGb: number | null; usedGb: number | null }[];
  guests: {
    machineId: string;
    id: number;
    kind: 'vm' | 'lxc';
    name: string | null;
    state: string;
    isTemplate: boolean;
    bridges: string[];
    /** It was on the node once. Kept for its last name. */
    isGone: boolean;
  }[];
}

/** Null for a machine that is no Proxmox node or was not read yet. */
export function readProxmoxFacts(database: Reader, machineId: string) {
  const row = database
    .select({ payload: snapshot.payload, fetchedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, proxmoxIntegration)))
    .get();
  // Only `saveProxmox` writes it.
  return row ? { ...(row.payload as unknown as ProxmoxFacts), readAt: formatMoment(row.fetchedAt) } : null;
}
