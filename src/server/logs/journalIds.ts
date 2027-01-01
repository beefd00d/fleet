import { z } from 'zod';
import type { Reader } from '../database/connection';
import { readSavedAudit } from '../detection/savedAudit';

/** Of `/etc/machine-id`, which is in each line of the journal as `_MACHINE_ID`. */
const answerSchema = z.object({
  status: z.literal('known'),
  value: z.object({ id: z.string().regex(/^[0-9a-f]{32}$/) }),
});

export type JournalId = { id: string } | { problem: string };

const unknownProblem =
  'Fleet does not know yet under which ID this machine sends its logs. The next full check reads it';
const sharedProblem =
  'Another machine has the same machine ID, as after copying a virtual machine. Fleet cannot tell whose lines they are';

/** Under which ID each of these machines sends its lines. A name would not do, because any machine can send any name. */
export function readJournalIds(database: Reader, machineIds: readonly string[]): Map<string, JournalId> {
  const ids = machineIds.map((machineId) => {
    const answer = readSavedAudit(database, machineId)?.audit.sections.system?.machine_id;
    return [machineId, answerSchema.safeParse(answer).data?.value.id] as const;
  });
  const describe = (id: string | undefined): JournalId => {
    if (!id) return { problem: unknownProblem };
    return ids.filter(([, other]) => other === id).length > 1 ? { problem: sharedProblem } : { id };
  };
  return new Map(ids.map(([machineId, id]) => [machineId, describe(id)]));
}
