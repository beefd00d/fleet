import { and, eq, gt, notExists } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import type { Reader, Transaction } from '../database/connection';
import { snapshot, systemDetails } from '../database/schema';
import { readPollState } from '../integrations/integrationHealth';
import type { PulseContainers, SeenContainer } from '../integrations/pulseContainers';
import { readOldestAcceptable } from '../schedules/schedules';
import { idOf } from '../systemDetails/parts';

/** The containers that Pulse saw have a row of their own in `snapshot`, because they are many and the dashboard reads the others. */
const containersKey = 'containers';

const amount = z.number().nullable();
const pulseSchema = z.object({
  seenAt: z.iso.datetime(),
  isComplete: z.boolean(),
  containers: z.array(
    z.object({
      name: z.string(),
      project: z.string().nullable(),
      swarmService: z.string().nullable(),
      isRunning: z.boolean(),
      cpuPercent: amount,
      memoryBytes: amount,
    }),
  ),
});

/** The containers of a machine, from the newest source that has them. */
export interface ContainerReading {
  seenAt: Date;
  /** From Pulse just now. Otherwise the containers can have changed since. */
  isLive: boolean;
  /** Too old to say anything about now. */
  isOld: boolean;
  /** False when containers are missing in the list. */
  isComplete: boolean;
  containers: SeenContainer[];
}

/** Null removes what was there. */
export function saveContainers(transaction: Transaction, machineId: string, found: PulseContainers | null) {
  const isThis = and(eq(snapshot.machineId, machineId), eq(snapshot.integration, containersKey));
  if (!found) {
    transaction.delete(snapshot).where(isThis).run();
    return;
  }
  const values = {
    payload: { ...found, containers: found.containers.map((one) => ({ ...one })) },
    fetchedAt: new Date(found.seenAt),
  };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: containersKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

const auditSchema = z.object({
  containers: z.array(
    z.object({
      name: z.string(),
      composeProject: z.string().nullable(),
      isSwarmService: z.boolean(),
      now: z.object({ state: z.string() }).optional(),
    }),
  ),
  now: z
    .object({
      unread: z.object({ containers: z.unknown() }).optional(),
      partial: z.object({ containers: z.unknown() }).optional(),
      kept: z.object({ containers: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
});

/** `<stack>_<service>` is how Docker names a service of a stack. */
const stackOf = (swarmService: string) => (swarmService.includes('_') ? (swarmService.split('_')[0] ?? null) : null);

function describeAudit(data: unknown): Pick<ContainerReading, 'isComplete' | 'containers'> | null {
  const found = auditSchema.safeParse(data).data;
  if (!found || found.now?.unread?.containers) return null;
  const kept = new Set(found.now?.kept?.containers);
  return {
    isComplete: !found.now?.partial?.containers,
    containers: found.containers
      // Those of an earlier look that the last one could not see.
      .filter(({ name }) => !kept.has(idOf(name)))
      .map(({ name, composeProject, isSwarmService, now }) => ({
        name,
        project: isSwarmService ? stackOf(name) : composeProject,
        swarmService: isSwarmService ? name : null,
        isRunning: now?.state === 'running',
        cpuPercent: null,
        memoryBytes: null,
      })),
  };
}

/** Of all machines, or of one. A machine of which nobody knows the containers is missing. */
export function readContainerReadings(
  database: Reader,
  machineId: string | null = null,
  now = new Date(),
): Map<string, ContainerReading> {
  const readings = new Map<string, ContainerReading>();
  const pulseLimit = readPollState(database, 'pulse').oldestAcceptable;
  const ageOf = (seenAt: Date) => now.getTime() - seenAt.getTime();
  const rows = database
    .select()
    .from(snapshot)
    .where(and(eq(snapshot.integration, containersKey), machineId ? eq(snapshot.machineId, machineId) : undefined))
    .all();
  const limitOf = (id: string) => readOldestAcceptable(database, 'full_check', id);
  for (const row of rows) {
    const found = pulseSchema.safeParse(row.payload).data;
    if (!found) continue;
    const seenAt = new Date(found.seenAt);
    const isLive = pulseLimit !== null && ageOf(seenAt) <= pulseLimit;
    const isOld = !isLive && ageOf(seenAt) > (limitOf(row.machineId) ?? 0);
    readings.set(row.machineId, { ...found, seenAt, isLive, isOld });
  }
  const newer = alias(systemDetails, 'newer');
  const sections = database
    .select({ machineId: systemDetails.machineId, data: systemDetails.data, seenAt: systemDetails.lastSeenAt })
    .from(systemDetails)
    .where(
      and(
        eq(systemDetails.section, 'containers'),
        machineId ? eq(systemDetails.machineId, machineId) : undefined,
        // Only the last version of each machine, because a year of versions is kept.
        notExists(
          database
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.machineId, systemDetails.machineId),
                eq(newer.section, 'containers'),
                gt(newer.firstSeenAt, systemDetails.firstSeenAt),
              ),
            ),
        ),
      ),
    )
    .all();
  for (const { machineId: id, data, seenAt } of sections) {
    const known = readings.get(id);
    if (known && (known.isLive || known.seenAt >= seenAt)) continue;
    const found = describeAudit(data);
    if (found) readings.set(id, { ...found, seenAt, isLive: false, isOld: ageOf(seenAt) > (limitOf(id) ?? 0) });
  }
  return readings;
}
