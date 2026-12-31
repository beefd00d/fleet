import type { Transaction } from '../server/database/connection';
import type { Job } from '../server/jobs/claimJob';
import { listCheckedMachines } from '../server/machines/checkedMachines';
import { requestTask } from '../server/schedules/schedules';
import type { JobType } from '../shared';

/** They only look, or change nothing on the machine itself. */
const harmlessTypes: readonly string[] = [
  'read_host_key',
  'test_login',
  'update_names',
  'preview_change',
  'look_at_truenas',
] satisfies JobType[];

/** Asks for a full check after a job, also after one that failed in the middle: that is when a machine is half changed. */
export function checkAfterJob(transaction: Transaction, { type, machineId, status }: Job) {
  if (!machineId || status === 'queued' || harmlessTypes.includes(type)) return;
  if (!listCheckedMachines(transaction).some(({ id }) => id === machineId)) return;
  requestTask(transaction, { taskKey: 'full_check', machineId, actor: 'fleet' });
}
