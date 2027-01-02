import {
  queryFirstLogs,
  queryLogs,
  VictoriaLogsError,
  type LogAnswer,
  type LogRow,
} from '../../server/integrations/victoriaLogs';
import type { Reader } from '../../server/database/connection';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { lineTimesQuery } from '../../server/logs/errorQuery';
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
      : 'The log server tokens cannot be decrypted. FLEET_SECRET_KEY is missing or has changed',
  );
}

interface Range {
  query: string;
  from: Date;
  until: Date;
  mostRows: number;
  signal: AbortSignal;
}

/** What a log server says with a line missing is no answer: a count, a group or a machine could be the one. */
function checkWhole({ droppedRows, isCut }: LogAnswer) {
  if (droppedRows > 0 || isCut) throw new VictoriaLogsError("The log server's response is too long to read");
}

/** The next server is asked when one fails, also when `read` cannot make anything of its answer. */
export async function askFirst<Value>(
  { servers, readToken }: LogServers,
  range: Range,
  read: (rows: LogRow[]) => Value,
): Promise<{ value: Value; server: LogServer }> {
  const { rows, server } = await queryFirstLogs(servers, readToken, { ...range, mostBytes }, (answer) => {
    checkWhole(answer);
    read(answer.rows);
  });
  return { value: read(rows), server };
}
export async function askOne(server: LogServer, readToken: string, range: Range): Promise<LogRow[]> {
  const answer = await queryLogs(server, readToken, { ...range, mostBytes });
  checkWhole(answer);
  return answer.rows;
}

/** VictoriaLogs writes nanoseconds. */
export function readMoment(text: string | undefined): string {
  const moment = new Date(text ?? '');
  if (Number.isNaN(moment.getTime()))
    throw new VictoriaLogsError('The log server sent a response that Fleet does not recognize');
  return moment.toISOString();
}

export function readCount(text: string | undefined): number {
  const count = Number(text || Number.NaN);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new VictoriaLogsError('The log server sent a response that Fleet does not recognize');
  }
  return count;
}

/** The times of the first and the last line of a machine in the last day. */
export interface LineTimes {
  first: string;
  last: string;
}
/** No machine can have it. A question about no machine at all has no form, and a server must be asked to know whether it answers. */
const journalIdOfNone = '0'.repeat(32);

/** What a server has of each machine, by journal ID. A problem when it did not answer. */
export type ServerLines = { server: LogServer } & ({ lines: ReadonlyMap<string, LineTimes> } | { problem: string });

export const readServerLines = (
  { servers, readToken }: LogServers,
  { journalIds, now, signal }: { journalIds: readonly string[]; now: Date; signal: AbortSignal },
): Promise<ServerLines[]> =>
  Promise.all(
    servers.map(async (server): Promise<ServerLines> => {
      try {
        const rows = await askOne(server, readToken, {
          query: lineTimesQuery(journalIds.length > 0 ? journalIds : [journalIdOfNone]),
          from: new Date(now.getTime() - errorCountHours * hour),
          until: now,
          mostRows: journalIds.length + 1,
          signal,
        });
        const lines = rows.map(({ journal_id: id = '', first, last }) => {
          const times = { first: readMoment(first), last: readMoment(last) };
          return [id, times] as const;
        });
        return { server, lines: new Map(lines) };
      } catch (error) {
        if (!(error instanceof VictoriaLogsError)) throw error;
        return { server, problem: error.message };
      }
    }),
  );

const silentMilliseconds = silentMinutes * 60_000;
export const isSilent = (lastLineAt: string, now: Date) => now.getTime() - Date.parse(lastLineAt) > silentMilliseconds;

/**
 * The servers that have lines of one machine, in the order to ask them. One that gets nothing from it any more would answer with too few
 * errors, and so would one that was set up again and has only the newest lines. Each comes after one that has more.
 */
export function orderServers(found: readonly ServerLines[], journalId: string, now: Date) {
  const having = found.flatMap((one) => {
    const times = 'lines' in one && one.lines.get(journalId);
    return times ? [{ server: one.server, times }] : [];
  });
  const earliest = Math.min(...having.map(({ times }) => Date.parse(times.first)));
  const rankOf = ({ times }: (typeof having)[number]) =>
    (isSilent(times.last, now) ? 2 : 0) + (Date.parse(times.first) - earliest > silentMilliseconds ? 1 : 0);
  return having.sort((first, second) => rankOf(first) - rankOf(second));
}

/** Why no server has lines of the machine. */
export function describeNoLines(found: readonly ServerLines[]): string {
  const problems = found.flatMap((one) => ('problem' in one ? [one.problem] : []));
  if (problems.length === 0) return `No line from this machine has arrived in the last ${errorCountHours} hours`;
  return problems.length === found.length
    ? `No log server responded. The first: ${problems[0]}`
    : 'The log server that responded has no line from this machine, and another did not respond';
}
