import { hasMachine, saveLogErrors, type ErrorGroup, type LogErrors } from '../../server/logs/logSnapshots';
import { VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { groupQuery, knownGroupsQuery, lastLinesQuery, type IgnoreRule } from '../../server/logs/errorQuery';
import { listIgnoreRules } from '../../server/logs/ignoreRules';
import { readJournalIds } from '../../server/logs/journalIds';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { errorCountHours, knownGroupDays, mostErrorGroups, type LogServer } from '../../shared';
import { StepFailure, succeeded, type Step } from '../jobContext';
import {
  askFirst,
  askOne,
  openLogServers,
  orderServers,
  readCount,
  readLastLines,
  readMoment,
  type LogServers,
} from './askLogServers';

const hour = 3_600_000;
const day = 24 * hour;

type FoundGroup = Omit<ErrorGroup, 'isNew'>;
const keyOf = ({ service, pattern }: Pick<ErrorGroup, 'service' | 'pattern'>) => JSON.stringify([service, pattern]);
/** For the page. A pattern has none of them, because VictoriaLogs replaced them. */
const withoutMisleadingSigns = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');

/**
 * Tells which groups were not there in the 7 days before `until`. Each day is a question of its own, because a week of lines can take longer
 * than an answer may. Null for a group when a day gave no answer, and when the server has nothing from before.
 */
async function findNew(
  {
    server,
    readToken,
    journalId,
    signal,
  }: { server: LogServer; readToken: string; journalId: string; signal: AbortSignal },
  groups: readonly FoundGroup[],
  until: Date,
): Promise<(group: FoundGroup) => boolean | null> {
  const known = new Set<string>();
  const ask = (query: string, from: number, end: number) =>
    askOne(server, readToken, {
      query,
      from: new Date(from),
      until: new Date(end),
      mostRows: groups.length + 1,
      signal,
    });
  let canTell = false;
  const days = Array.from({ length: knownGroupDays }, (_, daysBefore) => until.getTime() - daysBefore * day);
  try {
    const { rows } = await ask(lastLinesQuery([journalId]), until.getTime() - knownGroupDays * day, until.getTime());
    canTell = rows.length > 0;
    for (const end of canTell ? days : []) {
      const unknown = groups.filter((group) => !known.has(keyOf(group)));
      if (unknown.length === 0) break;
      const answer = await ask(knownGroupsQuery(journalId, unknown), end - day, end);
      for (const { service = '', group_text: pattern = '' } of answer.rows) known.add(keyOf({ service, pattern }));
    }
  } catch (error) {
    if (!(error instanceof VictoriaLogsError)) throw error;
    canTell = false;
  }
  return (group) => (known.has(keyOf(group)) ? false : canTell ? true : null);
}

async function readGroups(
  access: LogServers,
  { journalId, rules, signal }: { journalId: string; rules: readonly IgnoreRule[]; signal: AbortSignal },
  now: Date,
): Promise<LogErrors> {
  const from = new Date(now.getTime() - errorCountHours * hour);
  const looks = await readLastLines(access, { journalIds: [journalId], now, signal });
  const { rows, server } = await askFirst(
    { ...access, servers: orderServers(looks, journalId, now) },
    {
      query: groupQuery(journalId, rules, mostErrorGroups + 1),
      from,
      until: now,
      mostRows: mostErrorGroups + 2,
      signal,
    },
  );
  const groups = rows.slice(0, mostErrorGroups).map((row): FoundGroup => ({
    service: row.service ?? '',
    pattern: row.group_text ?? '',
    count: readCount(row.entries),
    firstAt: readMoment(row.first),
    lastAt: readMoment(row.last),
    sample: withoutMisleadingSigns(row.sample ?? ''),
  }));
  const isNew = await findNew({ server, readToken: access.readToken, journalId, signal }, groups, from);
  return {
    groups: groups.map((group) => ({ ...group, isNew: isNew(group) })),
    isMore: rows.length > mostErrorGroups,
    serverId: server.machineId,
  };
}

/** Reads the latest errors of one machine. No text of a line goes into the output of the job. */
export const readLogErrors: Step = async ({ database, settings, job, signal, log }) => {
  const machineId = jobParametersSchema.parse(job.parameters).logErrorsOf;
  const machineIds = listCheckedMachines(database).map(({ id }) => id);
  const id = machineId && readJournalIds(database, machineIds).get(machineId);
  if (!machineId || !id) throw new StepFailure('Fleet does not read the logs of this machine');
  if ('problem' in id) throw new StepFailure(id.problem);
  const access = openLogServers(database, settings);
  if ('skipped' in access) throw new StepFailure(access.skipped);

  const found = await readGroups(
    access,
    { journalId: id.id, rules: listIgnoreRules(database, machineId), signal },
    new Date(),
  ).catch((error: unknown) => {
    throw error instanceof VictoriaLogsError ? new StepFailure(error.message) : error;
  });
  signal.throwIfAborted();
  database.transaction(
    (transaction) => {
      if (!hasMachine(transaction, machineId)) throw new StepFailure('This machine no longer exists');
      saveLogErrors(transaction, machineId, found);
    },
    { behavior: 'immediate' },
  );
  log(`Found ${found.groups.length} different errors. They are on the page of the machine`);
  return succeeded;
};
