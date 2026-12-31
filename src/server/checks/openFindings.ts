import { and, eq, ne } from 'drizzle-orm';
import { checkDefinitions, isCheckKey, type CheckKey, type CheckSeverity } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult } from '../database/schema';

interface OpenFinding {
  /** The same from one check to the next. */
  id: string;
  key: CheckKey;
  severity: CheckSeverity;
}

/** Everything that is open on a machine. A check that could not look keeps what it found before. */
export const listOpenFindings = (database: Reader, machineId: string): OpenFinding[] =>
  database
    .select()
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), ne(checkResult.status, 'ok')))
    .all()
    .flatMap(({ checkKey, differences }) =>
      isCheckKey(checkKey)
        ? (differences ?? []).map(({ id, severity }) => ({ id: `${checkKey} ${id}`, key: checkKey, severity }))
        : [],
    );

/** The title of a check says what is right, so it is quoted. */
export const describeFindings = (findings: readonly OpenFinding[]) =>
  [...new Set(findings.map(({ key }) => `"${checkDefinitions[key].title}"`))].join(', ');
