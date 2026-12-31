import type { Transaction } from '../../server/database/connection';
import type { Job } from '../../server/jobs/claimJob';
import { applyChange, explainCutOffChange } from './applyChange';

/** Puts one finding of a check right. */
export const fixCheck = {
  steps: { fix_check: applyChange },
  end: (transaction: Transaction, job: Job) => explainCutOffChange(transaction, job, 'fix_check'),
};
