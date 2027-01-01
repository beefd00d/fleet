import { and, asc, eq } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { integrationState, service } from '../database/schema';
import { readSchedule } from '../schedules/schedules';
import { dokployKey, notConnectedProblem, readDokployReading } from './saveDokployServices';

const failedStatus = 'error';
/** The dashboard has room for a few words. The tab Services has all of them. */
const mostNames = 3;

/**
 * Apps whose last deployment failed, by machine. One that does not run although Dokploy says `done` gives no warning, because the owner
 * can have stopped it. What Dokploy said stays while it is away, but not once Fleet no longer reads it.
 */
export function listServiceWarnings(database: Reader): { machineId: string; text: string }[] {
  const state = database
    .select({ enabled: integrationState.enabled, problem: integrationState.problem })
    .from(integrationState)
    .where(eq(integrationState.integration, dokployKey))
    .get();
  if (state?.problem === notConnectedProblem) return [];
  if (state?.enabled === false || !readSchedule(database, 'dokploy_read').enabled) return [];
  const elsewhere = new Set(readDokployReading(database)?.elsewhere.map(({ id }) => id));
  const failed = database
    .select({ id: service.externalId, machineId: service.machineId, name: service.name })
    .from(service)
    .where(and(eq(service.source, 'dokploy'), eq(service.lastDeployStatus, failedStatus)))
    .orderBy(asc(service.name))
    .all()
    .filter(({ id }) => !elsewhere.has(id));
  const names = new Map<string, string[]>();
  for (const { machineId, name } of failed) names.set(machineId, [...(names.get(machineId) ?? []), name]);
  return [...names].map(([machineId, all]) => {
    const more = all.length > mostNames ? ` and ${all.length - mostNames} more` : '';
    return { machineId, text: `Dokploy app in error: ${all.slice(0, mostNames).join(', ')}${more}` };
  });
}
