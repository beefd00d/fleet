import type { Transaction } from '../../server/database/connection';
import type { Job } from '../../server/jobs/claimJob';
import { findUpdatesProblem } from '../../server/updatesOfMachines/findUpdatesProblem';
import {
  findUnappliedReason,
  readWantedUpdates,
  saveApplyProblem,
} from '../../server/updatesOfMachines/automaticUpdates';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { runRoles } from '../setUpMachine/runRoles';

/** The owner can change the schedule while the role runs, and no other job starts then. */
const mostRounds = 3;

/** Writes the schedule of the automatic updates on the machine. `runRoles` remembers what was written. */
const apply: Step = async (context) => {
  const { database, job, settings, log } = context;
  const machineId = job.machineId ?? '';
  for (let round = 1; round <= mostRounds; round += 1) {
    const wanted = readWantedUpdates(database, machineId);
    const problem = findUpdatesProblem(database, machineId, settings) ?? wanted.problem;
    if (problem) throw new StepFailure(problem);
    const when = wanted.time ? `at ${wanted.time} UTC` : 'at a time chosen by the system';
    log(wanted.isOn ? `Automatic security updates: on, daily ${when}` : 'Automatic security updates: off');
    await runRoles(context, 'automatic_updates');
    if (!findUnappliedReason(database, machineId)) break;
  }
  return succeeded;
};

export const applyUpdateSchedule = {
  steps: { apply_update_schedule: apply },
  end: (transaction: Transaction, { machineId, status }: Job) => {
    if (machineId && status !== 'succeeded') {
      saveApplyProblem(transaction, machineId, 'The last job to apply it to the machine did not finish successfully');
    }
  },
};
