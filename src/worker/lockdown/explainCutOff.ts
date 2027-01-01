import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Transaction } from '../../server/database/connection';
import { jobStep } from '../../server/database/schema';
import { cancelledNote, interruptedNote } from '../../server/jobs/claimJob';

interface CutOffStep {
  jobId: string;
  key:
    | 'lockdown'
    | 'turn_off_first_login'
    | 'fix_check'
    | 'change_firewall'
    | 'truenas_tailscale'
    | 'truenas_pulse'
    | 'truenas_logs';
  text: string;
}

/** Tells the owner what a machine does whose step lost its worker or was cancelled. For the end of a job. */
export function explainCutOff(transaction: Transaction, { jobId, key, text }: CutOffStep) {
  transaction
    .update(jobStep)
    .set({ output: sql`${jobStep.output} || ${text}` })
    .where(
      and(
        eq(jobStep.jobId, jobId),
        eq(jobStep.key, key),
        eq(jobStep.status, 'failed'),
        inArray(jobStep.error, [interruptedNote, cancelledNote]),
      ),
    )
    .run();
}
