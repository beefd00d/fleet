import type { ChangeResult } from '../../shared';
import type { Database } from '../database/connection';
import { startLogJob } from '../jobs/changeJobs';
import { listCheckedMachines } from '../machines/checkedMachines';

/** One job for each machine. A machine that refuses, such as one with another job, does not keep the others from starting. */
export function startSendingFromAll(
  database: Database,
  options: Parameters<typeof startLogJob>[3],
): ChangeResult<{ started: number; refused: { id: string; name: string; problem: string }[] }> {
  const machines = listCheckedMachines(database).filter(({ isCentral }) => !isCentral);
  const results = machines.map(({ id, name }) => ({
    id,
    name: name ?? 'A machine without a name',
    result: startLogJob(database, 'send_logs', id, options),
  }));
  const refused = results.flatMap(({ id, name, result }) => (result.ok ? [] : [{ id, name, problem: result.problem }]));
  const started = results.length - refused.length;
  if (started === 0) {
    const [first] = refused;
    return { ok: false, problem: first ? `${first.name}: ${first.problem}` : 'Fleet has not set up a machine yet' };
  }
  return { ok: true, started, refused };
}
