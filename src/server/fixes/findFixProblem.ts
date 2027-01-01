import { and, eq } from 'drizzle-orm';
import type { CheckDifference, CheckKey, FixFinding } from '../../shared';
import { markOfDifference } from '../checks/accept';
import { readCheckActions } from '../checks/checkActions';
import type { Reader } from '../database/connection';
import { checkResult } from '../database/schema';

const findingGone = 'This finding is not open any more. Look at what is there now';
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

export function findFixProblem(database: Reader, finding: FixFinding): string | null {
  const found = findFixableDifference(database, finding);
  return 'problem' in found ? found.problem : null;
}
