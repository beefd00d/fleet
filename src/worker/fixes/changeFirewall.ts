import type { Transaction } from '../../server/database/connection';
import { forgetRules } from '../../server/firewall/forgetRules';
import type { Job } from '../../server/jobs/claimJob';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { applyChange, explainCutOffChange } from './applyChange';

/** Adds, edits or removes a rule for the owner. */
export const changeFirewall = {
  steps: { change_firewall: applyChange },
  end: (transaction: Transaction, job: Job) => {
    explainCutOffChange(transaction, job, 'change_firewall');
    const { change } = jobParametersSchema.safeParse(job.parameters).data ?? {};
    if (job.status !== 'succeeded' || change?.type !== 'firewall_rules' || !job.machineId) return;
    forgetRules(transaction, job.machineId, change.remove);
  },
};
