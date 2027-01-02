import { and, eq } from 'drizzle-orm';
import type { CheckDifference, CheckKey, FixFinding } from '../../shared';
import { markOfDifference } from '../checks/accept';
import { readCheckActions } from '../checks/checkActions';
import type { Reader } from '../database/connection';
import { checkResult } from '../database/schema';

const findingGone = 'This finding has changed or is no longer open. Review the current findings';
const notFixable =
  'Fleet cannot fix this finding, so nothing was started. Read what it says, and put it right yourself';

export const readOpenDifferences = (database: Reader, machineId: string, checkKey: CheckKey) =>
  database
    .select({ differences: checkResult.differences })
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, checkKey)))
    .get()?.differences ?? [];

/** The open finding that **Fix it** is about, or why Fleet does not fix it. */
export function findFixableDifference(
  database: Reader,
  { machineId, checkKey, mark }: FixFinding,
): { difference: CheckDifference } | { problem: string } {
  const difference = readOpenDifferences(database, machineId, checkKey).find(
    (entry) => markOfDifference(entry) === mark,
  );
  if (!difference) return { problem: findingGone };
  return readCheckActions(database).canFix(machineId, checkKey, difference) ? { difference } : { problem: notFixable };
}

/**
 * With `isUnfinished` for a job that was cut off or failed. Its change can be on the machine with the undo still armed, and a check then sees
 * no finding. The owner runs it again to finish, and it compares the machine with the preview first.
 */
export function findFixProblem(
  database: Reader,
  finding: FixFinding,
  { isUnfinished = false }: { isUnfinished?: boolean } = {},
): string | null {
  const found = findFixableDifference(database, finding);
  if ('difference' in found) return null;
  if (!isUnfinished || found.problem !== findingGone) return found.problem;
  return readCheckActions(database).canFix(finding.machineId, finding.checkKey) ? null : notFixable;
}
