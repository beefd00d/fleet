import { and, eq, gte, or } from 'drizzle-orm';
import { parseAudit, type Audit, type JsonValue } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { job, snapshot } from '../database/schema';
import { isHeldByWorker } from '../jobs/runningJobs';

/** The name in the table `snapshot`. */
const auditIntegration = 'fleet_audit';

/** Keeps the whole answer of fleet-audit, over the one before it. */
export function saveAudit(transaction: Transaction, machineId: string, audit: Audit, seenAt: Date) {
  // It came as JSON.
  const values = { payload: audit as unknown as JsonValue, fetchedAt: seenAt };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: auditIntegration, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** The last answer of fleet-audit on a machine, or null when it never gave one in a form that this version knows. */
export function readSavedAudit(database: Reader, machineId: string): { audit: Audit; seenAt: Date } | null {
  const row = database
    .select({ payload: snapshot.payload, seenAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, auditIntegration)))
    .get();
  const audit = parseAudit(row?.payload);
  return row && audit ? { audit, seenAt: row.seenAt } : null;
}

/** Whether a job worked on the machine at any moment since then. What was read in between can be half of a change. */
export const hasJobWorkedSince = (database: Reader, machineId: string, since: Date): boolean =>
  database
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.machineId, machineId),
        or(isHeldByWorker(database), gte(job.startedAt, since), gte(job.finishedAt, since)),
      ),
    )
    .limit(1)
    .get() !== undefined;
