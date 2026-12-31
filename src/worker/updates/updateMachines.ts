import { eq } from 'drizzle-orm';
import { job as jobTable } from '../../server/database/schema';
import type { Transaction } from '../../server/database/connection';
import { cancelWaitingUpdates } from '../../server/jobs/changeJobs';
import { cancelledNote, type Job } from '../../server/jobs/claimJob';
import { saveJobParameters } from '../../server/jobs/jobParameters';
import { advanceRun } from '../../server/updatesOfMachines/advanceRun';
import { readUpdateRun } from '../../server/updatesOfMachines/updateRun';
import { lookAgainIn, StepFailure, succeededWith, type Step } from '../jobContext';

const pauseMilliseconds = 5000;

/** One look at the machine whose turn it is. In between, this job takes no place from the ones that it waits for. */
const look: Step = async ({ database, job, log, settings }) => {
  const run = readUpdateRun(job);
  if (!run) throw new StepFailure('This job does not say which machines to update');
  const result = database.transaction(
    (transaction) => {
      // The owner cancelled it a moment ago, and must not see another machine start.
      if (
        transaction.select({ status: jobTable.status }).from(jobTable).where(eq(jobTable.id, job.id)).get()?.status !==
        'running'
      )
        return { status: 'waiting' as const, note: cancelledNote, run };
      const next = advanceRun(transaction, run, { settings, now: new Date() });
      saveJobParameters(transaction, job.id, { updateRun: next.run });
      return next;
    },
    { behavior: 'immediate' },
  );
  for (const [index, { name, state, note }] of result.run.machines.entries()) {
    if (state !== run.machines[index]?.state) log(`${name}: ${state}${note ? `. ${note}` : ''}`);
  }
  if (result.status === 'waiting') return lookAgainIn(pauseMilliseconds, result.note);
  if (result.problem) {
    const notStarted = result.run.machines.filter(({ state }) => state === 'waiting').length;
    throw new StepFailure(
      `${result.problem}${notStarted > 0 ? `. Fleet stopped here, and did not start with the other ${notStarted}` : ''}`,
    );
  }
  return succeededWith('All of them are updated');
};

export const updateMachines = {
  steps: { update_machines: look },
  /** Also when the worker starts again too late to go on, before it takes any job. */
  end: (transaction: Transaction, ended: Job) => {
    if (ended.status !== 'queued') cancelWaitingUpdates(transaction, ended);
  },
};
