import { queryFirstLogs, queryLogs, VictoriaLogsError, type LogRow } from '../../server/integrations/victoriaLogs';
import type { Reader } from '../../server/database/connection';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { lastLinesQuery } from '../../server/logs/errorQuery';
import type { WorkerSettings } from '../../server/settings';
import type { TaskSkip } from '../../server/schedules/schedules';
import { errorCountHours, silentMinutes, type LogServer } from '../../shared';

const hour = 3_600_000;
const mostBytes = 4 * 1024 * 1024;

export interface LogServers {
  servers: readonly LogServer[];
  readToken: string;
}

/** The servers in the order in which they are asked, or why there is nothing to ask. */
export function openLogServers(database: Reader, settings: WorkerSettings): LogServers | TaskSkip {
  const servers = readLogServers(database);
  if (!servers) throw new Error('This version of Fleet cannot read its list of log servers');
  if (servers.length === 0) return { skipped: 'There are no log servers yet' };
  const saved = logServerAccess.read(settings);
  if (saved.state === 'set') return { servers, readToken: saved.access.readToken };
  throw new Error(
    saved.state === 'missing'
      ? 'Fleet has no token for the log servers'
      : 'The tokens of the log servers cannot be opened. FLEET_SECRET_KEY is missing or has changed',
  );
}

interface Range {
  query: string;
  from: Date;
  until: Date;
  mostRows: number;
  signal: AbortSignal;
}

/** What a log server says with a line missing is no answer: a count or a group could be the one. */
function checkWhole<Answer extends { rows: LogRow[]; droppedRows: number }>(answer: Answer): Answer {
  if (answer.droppedRows > 0) throw new VictoriaLogsError('The log server gave an answer that is too long to read');
  return answer;
}

export const askFirst = async ({ servers, readToken }: LogServers, range: Range) =>
  checkWhole(await queryFirstLogs(servers, readToken, { ...range, mostBytes }));
export const askOne = async (server: LogServer, readToken: string, range: Range) =>
  checkWhole(await queryLogs(server, readToken, { ...range, mostBytes }));

/** VictoriaLogs writes nanoseconds. */
export function readMoment(text: string | undefined): string {
  const moment = new Date(text ?? '');
  if (Number.isNaN(moment.getTime()))
    throw new VictoriaLogsError('The log server gave an answer that Fleet does not know');
  return moment.toISOString();
}

export function readCount(text: string | undefined): number {
  const count = Number(text || Number.NaN);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new VictoriaLogsError('The log server gave an answer that Fleet does not know');
  }
  return count;
}

/** When a server got the last line of each machine in the last day, by journal ID. A problem when it did not answer. */
export type LastLines = { server: LogServer } & ({ lines: ReadonlyMap<string, string> } | { problem: string });

export const readLastLines = (
  { servers, readToken }: LogServers,
  { journalIds, now, signal }: { journalIds: readonly string[]; now: Date; signal: AbortSignal },
): Promise<LastLines[]> =>
  Promise.all(
    servers.map(async (server): Promise<LastLines> => {
      try {
        const { rows } = await askOne(server, readToken, {
          query: lastLinesQuery(journalIds),
          from: new Date(now.getTime() - errorCountHours * hour),
          until: now,
          mostRows: journalIds.length + 1,
          signal,
        });
        const lines = rows.flatMap((row) => (row.journal_id ? [[row.journal_id, readMoment(row.last)] as const] : []));
        return { server, lines: new Map(lines) };
      } catch (error) {
        if (!(error instanceof VictoriaLogsError)) throw error;
        return { server, problem: error.message };
      }
    }),
  );

export const isSilent = (lastLineAt: string | undefined, now: Date) =>
  lastLineAt === undefined || now.getTime() - new Date(lastLineAt).getTime() > silentMinutes * 60_000;

/**
 * The servers to ask about one machine. One that gets nothing from it any more would answer with too few errors, so it comes after one that
 * does. One that did not answer just now comes last.
 */
export function orderServers(found: readonly LastLines[], journalId: string, now: Date): LogServer[] {
  const rankOf = (one: LastLines) => ('problem' in one ? 2 : isSilent(one.lines.get(journalId), now) ? 1 : 0);
  return [...found].sort((first, second) => rankOf(first) - rankOf(second)).map(({ server }) => server);
}
