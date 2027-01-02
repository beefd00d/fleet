import { and, eq, ne } from 'drizzle-orm';
import { isCheckKey, type CheckKey, type CheckSeverity } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult } from '../database/schema';
import { titleOfFinding } from './findingText';

interface OpenFinding {
  /** The same from one check to the next. */
  id: string;
  key: CheckKey;
  severity: CheckSeverity;
  title: string;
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
        ? (differences ?? []).map((difference) => ({
            id: `${checkKey} ${difference.id}`,
            key: checkKey,
            severity: difference.severity,
            title: titleOfFinding(checkKey, 'unknown', [difference]),
          }))
        : [],
    );

export const describeFindings = (findings: readonly OpenFinding[]) =>
  [...new Set(findings.map(({ title }) => `"${title}"`))].join(', ');
