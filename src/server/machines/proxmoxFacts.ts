import { and, asc, eq, sql } from 'drizzle-orm';
import type { GuestKind } from '../../shared';
import type { Reader } from '../database/connection';
import { guest, snapshot } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { guestReadSeconds } from '../schedules/schedules';

/** The name in the table `snapshot`. */
export const proxmoxIntegration = 'proxmox';

/** What a Proxmox node said about itself the last time. Its guests are in the table `guest`. */
export interface ProxmoxFacts {
  name: string;
  version: string;
  inCluster: boolean;
  storage: { name: string; type: string; isActive: boolean; sizeGb: number | null; usedGb: number | null }[];
  /** In milliseconds. Null before the first list of guests. The node can answer while its guests cannot be read. */
  guestsReadAt: number | null;
}

/** One reading can fail, such as while the node restarts. */
const oldestReadMilliseconds = 3 * guestReadSeconds * 1000;

export function readProxmoxPayload(database: Reader, machineId: string) {
  const row = database
    .select({ payload: snapshot.payload })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, proxmoxIntegration)))
    .get();
  // Only `saveProxmox` writes it.
  return row && { payload: row.payload as unknown as ProxmoxFacts };
}

/** Null for a machine that is no Proxmox node or was not read yet. */
export function readProxmoxFacts(database: Reader, machineId: string) {
  const found = readProxmoxPayload(database, machineId);
  if (!found) return null;
  const { version, storage, guestsReadAt } = found.payload;
  return {
    version,
    storage,
    // Without a time in what was saved before there was a table of guests.
    guestsReadAt: guestsReadAt ? formatMoment(new Date(guestsReadAt)) : null,
    isOutdated: Boolean(guestsReadAt) && Date.now() - Number(guestsReadAt) > oldestReadMilliseconds,
  };
}

/** The guests of a node, with those that are gone at the end. */
export const listGuests = (database: Reader, nodeId: string) =>
  database
    .select()
    .from(guest)
    .where(eq(guest.nodeId, nodeId))
    .orderBy(sql`${guest.goneAt} is not null`, asc(guest.number))
    .all()
    .map(
      ({
        id,
        number,
        kind,
        name,
        state,
        isTemplate,
        cores,
        ramMb,
        disks,
        diskTotalGb,
        bridges,
        addresses,
        ...row
      }) => ({
        id,
        number,
        kind,
        name,
        state,
        isTemplate,
        cores,
        ramMb,
        disks,
        diskTotalGb,
        bridges,
        addresses,
        firstSeenAt: formatMoment(row.firstSeenAt),
        lastSeenAt: formatMoment(row.lastSeenAt),
        goneAt: row.goneAt && formatMoment(row.goneAt),
      }),
    );

export type GuestRow = ReturnType<typeof listGuests>[number];

export const guestTitle = ({ number, kind, name }: { number: number; kind: GuestKind; name: string | null }) =>
  `${kind === 'vm' ? 'VM' : 'container'} ${number}${name ? ` (${name})` : ''}`;
