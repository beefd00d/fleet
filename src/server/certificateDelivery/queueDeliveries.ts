import { and, eq, sql } from 'drizzle-orm';
import type { Transaction } from '../database/connection';
import { certificateTarget, job } from '../database/schema';
import { queueJob } from '../jobs/changeJobs';

const jobType = 'deliver_certificate';

/** One job for each machine that needs the certificate, so that one that is away holds up no other. One that waits already brings the newest files. */
export function queueDeliveries(transaction: Transaction, certificateId: string) {
  const targets = transaction
    .select({ id: certificateTarget.id, machineId: certificateTarget.machineId })
    .from(certificateTarget)
    .where(eq(certificateTarget.certificateId, certificateId))
    .all();
  for (const { id, machineId } of targets) {
    const waiting = transaction
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.type, jobType),
          eq(job.status, 'queued'),
          eq(sql`json_extract(${job.parameters}, '$.certificateTargetId')`, id),
        ),
      )
      .get();
    if (!waiting) queueJob(transaction, jobType, machineId, { certificateTargetId: id });
  }
}
