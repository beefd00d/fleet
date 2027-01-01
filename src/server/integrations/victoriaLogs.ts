import type { LogServer } from '../../shared';

const answerMilliseconds = 10_000;
/** One line of VictoriaLogs has all fields of a log line. A longer one is left out and counted. */
const longestLineBytes = 64 * 1024;
const newline = 0x0a;
const unauthorizedStatuses: readonly number[] = [401, 403];

/** The message is a sentence for the owner, without a token and without anything from a log. */
export class VictoriaLogsError extends Error {}

/** A line of a log as VictoriaLogs gives it. Every value is the text of a stranger. */
export type LogRow = Readonly<Record<string, string>>;

export interface LogAnswer {
  rows: LogRow[];
  /** Lines that were too long to read. */
  droppedRows: number;
  /** There can be more than `rows`. A number that is counted from them is then too low. */
  isCut: boolean;
}

export interface LogQuestion {
  /** In LogsQL. Everything in it that is not from Fleet itself goes through `quoteForLogsQl`. */
  query: string;
  from: Date;
  until: Date;
  mostRows: number;
  mostBytes: number;
  signal: AbortSignal;
}

/** A text in LogsQL that can only ever be one text, whatever is in it. */
export const quoteForLogsQl = (text: string) => JSON.stringify(text.replace(/\p{Surrogate}/gu, '\uFFFD'));

/** Asks one server. Throws a `VictoriaLogsError` when that fails, also when it fails in the middle of an answer. */
export async function queryLogs(server: LogServer, readToken: string, question: LogQuestion): Promise<LogAnswer> {
  const { query, from, until, mostRows, signal } = question;
  const stopping = new AbortController();
  const limits = AbortSignal.any([signal, stopping.signal, AbortSignal.timeout(answerMilliseconds)]);
  try {
    const response = await fetch(`http://${server.address}:${server.port}/select/logsql/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readToken}` },
      body: new URLSearchParams({
        query,
        start: from.toISOString(),
        end: until.toISOString(),
        limit: String(mostRows),
        timeout: `${answerMilliseconds}ms`,
      }),
      // The token must not follow to another address.
      redirect: 'error',
      signal: limits,
    });
    // Never the text of a refusal, because it repeats the question.
    if (unauthorizedStatuses.includes(response.status)) {
      throw new VictoriaLogsError('The log server does not accept the token of Fleet');
    }
    if (!response.ok) throw new VictoriaLogsError(`The log server answered with HTTP ${response.status}`);
    return await readRows(response, question);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VictoriaLogsError) throw error;
    // Without the cause, because it can have a part of the answer.
    throw new VictoriaLogsError('The log server cannot be reached, or stopped in the middle of its answer');
  } finally {
    // VictoriaLogs goes on searching until the connection ends.
    stopping.abort();
  }
}

async function readRows(response: Response, { mostRows, mostBytes }: LogQuestion): Promise<LogAnswer> {
  const rows: LogRow[] = [];
  let droppedRows = 0;
  let bytes = 0;
  let parts: Uint8Array[] = [];
  let lineBytes = 0;
  const add = (part: Uint8Array) => {
    lineBytes += part.byteLength;
    if (lineBytes <= longestLineBytes) parts.push(part);
    else parts = [];
  };
  const endLine = () => {
    if (lineBytes > longestLineBytes) droppedRows += 1;
    else if (lineBytes > 0) rows.push(parseRow(Buffer.concat(parts).toString('utf8')));
    parts = [];
    lineBytes = 0;
  };
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > mostBytes) return { rows, droppedRows, isCut: true };
    let start = 0;
    for (let end = chunk.indexOf(newline); end !== -1; end = chunk.indexOf(newline, start)) {
      add(chunk.subarray(start, end));
      endLine();
      start = end + 1;
      // A server that ignores the limit.
      if (rows.length > mostRows) return { rows: rows.slice(0, mostRows), droppedRows, isCut: true };
    }
    add(chunk.subarray(start));
  }
  endLine();
  return { rows, droppedRows, isCut: rows.length + droppedRows >= mostRows };
}

/** After HTTP 200, VictoriaLogs can only tell of an error inside the answer. Then none of it counts. */
function parseRow(line: string): LogRow {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    row = null;
  }
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    throw new VictoriaLogsError('The log server gave an answer that Fleet does not know');
  }
  const entries = Object.entries(row).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return Object.fromEntries(entries);
}

/**
 * Asks the first server, and the next one only when that fails. Each holds a full copy, so their answers are never added together.
 * `problems` are of those that failed before the one that answered.
 */
export async function queryFirstLogs(
  servers: readonly LogServer[],
  readToken: string,
  question: LogQuestion,
  /** Throws a `VictoriaLogsError` for an answer that is of no use, and then the next server is asked. */
  check: (answer: LogAnswer) => void = () => undefined,
): Promise<LogAnswer & { server: LogServer; problems: { server: LogServer; problem: string }[] }> {
  const problems: { server: LogServer; problem: string }[] = [];
  for (const server of servers) {
    try {
      const answer = await queryLogs(server, readToken, question);
      check(answer);
      return { ...answer, server, problems };
    } catch (error) {
      if (!(error instanceof VictoriaLogsError)) throw error;
      problems.push({ server, problem: error.message });
    }
  }
  const [first] = problems;
  throw new VictoriaLogsError(
    first ? `No log server answered. The first: ${first.problem}` : 'There are no log servers',
  );
}
