import type { Database } from '../../server/database/connection';
import { VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { countQuery } from '../../server/logs/errorQuery';
import { listIgnoreRules } from '../../server/logs/ignoreRules';
import { readJournalIds } from '../../server/logs/journalIds';
import {
  forgetOldLogErrors,
  hasMachine,
  readAllLogCounts,
  saveLogCounts,
  type LogCounts,
} from '../../server/logs/logSnapshots';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { errorCountHours } from '../../shared';
import type { FleetTask } from '../tasks/task';
import {
  askFirst,
  openLogServers,
  orderServers,
  readCount,
  readLastLines,
  type LastLines,
  type LogServers,
} from './askLogServers';

const hour = 3_600_000;
/** So that one machine with very many lines does not hold up the others. */
const questionsAtOnce = 4;

interface Round {
  database: Database;
  access: LogServers;
  found: LastLines[];
  now: Date;
  signal: AbortSignal;
}

async function countOne(
  { database, access, found, now, signal }: Round,
  machineId: string,
  journalId: string,
): Promise<NonNullable<LogCounts['counts']> | null> {
  const servers = orderServers(found, journalId, now);
  const range = { from: new Date(now.getTime() - errorCountHours * hour), until: now, mostRows: 2, signal };
  const { rows, server } = await askFirst(
    { ...access, servers },
    { ...range, query: countQuery(journalId, listIgnoreRules(database, machineId)) },
  );
  const look = found.find((one) => one.server === server);
  const lastLineAt = look && 'lines' in look ? look.lines.get(journalId) : undefined;
  // Zero errors in no lines at all says nothing.
  if (!lastLineAt) return null;
  const [row] = rows;
  const hidden = row?.hidden === undefined ? 0 : readCount(row.hidden);
  return {
    errors: readCount(row?.found) - hidden,
    hidden,
    unclassified: readCount(row?.unclassified),
    serverId: server.machineId,
    lastLineAt,
    countedAt: now.toISOString(),
  };
}

const noLinesProblem = `No line of this machine has arrived in the last ${errorCountHours} hours`;

/** Counts for each machine the errors of the last day. What cannot be counted keeps its last counts, with their age and the reason. */
export const countLogErrors: FleetTask = async (database, settings, signal) => {
  forgetOldLogErrors(database);
  const access = openLogServers(database, settings);
  if ('skipped' in access) return access;
  const machineIds = listCheckedMachines(database).map(({ id }) => id);
  const ids = readJournalIds(database, machineIds);
  const known = [...ids].flatMap(([machineId, id]) => ('id' in id ? [{ machineId, journalId: id.id }] : []));
  const save = (machineId: string, saved: Partial<LogCounts>) =>
    database.transaction(
      (transaction) => {
        // The owner can have deleted it meanwhile.
        if (!hasMachine(transaction, machineId)) return;
        const before = readAllLogCounts(transaction, machineId).get(machineId);
        saveLogCounts(transaction, machineId, { counts: before?.counts ?? null, problem: null, ...saved });
      },
      { behavior: 'immediate' },
    );
  for (const [machineId, id] of ids) if ('problem' in id) save(machineId, { counts: null, problem: id.problem });
  if (known.length === 0) return { skipped: 'Fleet does not know yet which machines send logs' };

  const now = new Date();
  const found = await readLastLines(access, { journalIds: known.map(({ journalId }) => journalId), now, signal });
  const [first] = found;
  if (first && 'problem' in first && found.every((one) => 'problem' in one)) {
    throw new VictoriaLogsError(`No log server answered. The first: ${first.problem}`);
  }
  const waiting = [...known];
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { machineId, journalId } = next;
      try {
        const counts = await countOne({ database, access, found, now, signal }, machineId, journalId);
        save(machineId, { counts, problem: counts ? null : noLinesProblem });
      } catch (error) {
        if (!(error instanceof VictoriaLogsError)) throw error;
        save(machineId, { problem: error.message });
      }
    }
  };
  await Promise.all(Array.from({ length: questionsAtOnce }, work));
  return undefined;
};
