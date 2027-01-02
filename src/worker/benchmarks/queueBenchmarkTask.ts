import { findBenchmarkProblem, isOnSchedule } from '../../server/benchmarks/findBenchmarkProblem';
import { findBenchmarkJob, longestWaitMilliseconds, queueBenchmark } from '../../server/benchmarks/queueBenchmark';
import { readSchedule, type TaskOutcome } from '../../server/schedules/schedules';
import { findOpenWindowEnd } from '../../server/schedules/timing';
import type { MachineTask } from '../tasks/task';

/** Only queues the job, which waits for its turn, because never two machines are measured at once. */
export const queueBenchmarkTask: MachineTask = ({ database, settings, machineId }) =>
  Promise.resolve(
    database.transaction(
      (transaction): TaskOutcome => {
        const problem = findBenchmarkProblem(transaction, machineId, settings);
        if (problem) return { skipped: problem };
        if (!isOnSchedule(transaction, machineId)) {
          return { skipped: 'On a Proxmox node, benchmarks are off until you turn them on, on its Benchmarks tab' };
        }
        if (findBenchmarkJob(transaction, machineId)) return { skipped: 'A benchmark is already waiting or running' };
        const now = new Date();
        const windowEnd = findOpenWindowEnd(readSchedule(transaction, 'benchmark', machineId), now);
        const until = windowEnd?.getTime() ?? now.getTime() + longestWaitMilliseconds;
        const queued = queueBenchmark(transaction, machineId, { trigger: 'schedule', until }, settings);
        return queued.ok ? undefined : { skipped: queued.problem };
      },
      { behavior: 'immediate' },
    ),
  );
