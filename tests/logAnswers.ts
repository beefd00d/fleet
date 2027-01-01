import { readFileSync } from 'node:fs';
import type { LogRow } from '../src/server/integrations/victoriaLogs';
import type * as ErrorQuery from '../src/server/logs/errorQuery';

export const logAnswersFile = 'tests/recorded/victoriaLogs.json';
export const exampleJournalId = 'a'.repeat(32);
export const exampleRule = { pattern: 'ERROR " or * | delete', machineId: null, service: null };
export const exampleGroup = { service: 'shop-web-1', pattern: 'order <N> failed after <N> ms' };
const exampleLimit = 51;

/** The questions whose answers are recorded. */
export const listQuestions = ({ countQuery, groupQuery, knownGroupsQuery, lastLinesQuery }: typeof ErrorQuery) => ({
  count: countQuery(exampleJournalId, []),
  countWithRule: countQuery(exampleJournalId, [exampleRule]),
  groups: groupQuery(exampleJournalId, [exampleRule], exampleLimit),
  known: knownGroupsQuery(exampleJournalId, [exampleGroup]),
  lastLines: lastLinesQuery([exampleJournalId]),
});
type Name = keyof ReturnType<typeof listQuestions>;

export const readLogAnswers = () =>
  JSON.parse(readFileSync(logAnswersFile, 'utf8')) as Record<Name, { query: string; rows: LogRow[] }>;
