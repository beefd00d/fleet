import { queueWindowRestart } from '../../server/jobs/changeJobs';
import type { TaskOutcome } from '../../server/schedules/schedules';
import { readSchedule } from '../../server/schedules/schedules';
import { findOpenWindowEnd } from '../../server/schedules/timing';
import { findRestartRefusal, hasRestartAhead, isCheckAhead } from '../../server/updatesOfMachines/automaticRestart';
import type { MachineTask } from './task';

/** Only queues the job, which waits inside the window for its turn and judges everything again. */
export const restartInWindow: MachineTask = ({ database, settings, machineId }) =>
  Promise.resolve(
    database.transaction(
      (transaction): TaskOutcome => {
        const until = findOpenWindowEnd(readSchedule(transaction, 'restart_window', machineId), new Date());
        if (!until) return { skipped: 'The window is closed' };
        if (hasRestartAhead(transaction, machineId)) return { skipped: 'A restart is already waiting or running' };
        // A check that is about to look can still change the answer.
        const refusal = isCheckAhead(transaction, machineId)
          ? null
          : findRestartRefusal(transaction, machineId, settings);
        if (refusal) return { skipped: refusal };
        const queued = queueWindowRestart(transaction, { machineId, until }, settings);
        return queued.ok ? undefined : { skipped: queued.problem };
      },
      { behavior: 'immediate' },
    ),
  );
