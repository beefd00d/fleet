import type { Transaction } from '../../server/database/connection';
import type { Job } from '../../server/jobs/claimJob';
import { findUpdatesProblem } from '../../server/updatesOfMachines/findUpdatesProblem';
import { readWantedUpdates, saveApplyProblem } from '../../server/updatesOfMachines/automaticUpdates';
import { getTimezone } from '../../server/timezone';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { runRoles } from '../setUpMachine/runRoles';

/** Writes the schedule of the automatic updates on the machine. `runRoles` remembers what was written. */
const apply: Step = async (context) => {
  const { database, job, settings, log } = context;
  const machineId = job.machineId ?? '';
  const wanted = readWantedUpdates(database, machineId);
  const problem = findUpdatesProblem(database, machineId, settings) ?? wanted.problem;
  if (problem) throw new StepFailure(problem);
  const when = wanted.time ? `at ${wanted.time}, ${getTimezone()}` : 'at the time of the system';
  log(wanted.isOn ? `Automatic security updates: on, daily ${when}` : 'Automatic security updates: off');
  await runRoles(context, 'automatic_updates');
  return succeeded;
};

export const applyUpdateSchedule = {
  steps: { apply_update_schedule: apply },
  end: (transaction: Transaction, { machineId, status }: Job) => {
    if (machineId && status !== 'succeeded') {
      saveApplyProblem(transaction, machineId, 'The last job that should change it on the machine did not succeed');
    }
  },
};
