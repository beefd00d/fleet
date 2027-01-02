import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { queryLogs, type LogRow } from '../src/server/integrations/victoriaLogs';
import * as errorQuery from '../src/server/logs/errorQuery';
import { logCases, type Verdict } from './logCases';
import { exampleJournalId, exampleRule, logAnswersFile, listQuestions } from './logAnswers';

// Sends the lines of `logCases.ts` to an empty VictoriaLogs, compares what its rules make of them, and records its answers for the unit
// tests. Needed after each change of a question and of the version. See "Questions to the log servers" in docs/testing.md.

const hour = 3_600_000;
const mostRows = 200;
const [host = '', port = ''] = (process.env.FLEET_TEST_LOG_SERVER ?? '').split(':');
if (!host || !port) throw new Error('FLEET_TEST_LOG_SERVER must have the address and port of an empty VictoriaLogs');

const now = new Date();
const ask = async (query: string, from = new Date(now.getTime() - 24 * hour), until = now): Promise<LogRow[]> => {
  const server = { machineId: 'log01', address: host, port: Number(port) };
  const { signal } = new AbortController();
  const limits = { mostRows, mostBytes: 1024 * 1024, signal };
  return (await queryLogs(server, 'none', { query, from, until, ...limits })).rows;
};
async function send(rows: LogRow[]) {
  const response = await fetch(`http://${host}:${port}/insert/jsonline?_stream_fields=_MACHINE_ID`, {
    method: 'POST',
    body: rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
  });
  if (!response.ok) throw new Error(`VictoriaLogs answered ${response.status}`);
}

// A machine for each line, so that each has an answer of its own.
const cases = logCases.map((one) => ({ ...one, journalId: randomBytes(16).toString('hex') }));
const momentOf = (ago: number) => new Date(now.getTime() - ago).toISOString();
const example = (index: number, ago: number, more: LogRow): LogRow => ({
  _MACHINE_ID: exampleJournalId,
  _time: momentOf(ago + index * 1000),
  ...more,
});
const shop = { CONTAINER_ID: '0123456789ab', CONTAINER_NAME: 'shop-web-1' };
const exampleLines = [
  ...Array.from({ length: 1000 }, (_, index) =>
    example(index, hour, { ...shop, _msg: `level=error msg="order ${index} failed after ${index * 3} ms"` }),
  ),
  example(0, 30 * hour, { ...shop, _msg: 'level=error msg="order 7 failed after 9 ms"' }),
  example(0, 2 * hour, { ...shop, _msg: `ERROR ${exampleRule.pattern.slice('ERROR '.length)}` }),
  example(1, 2 * hour, { ...shop, _msg: 'level=error msg="<img src=x onerror=alert(1)> \u202E password=example"' }),
  example(2, 2 * hour, { ...shop, _msg: 'no level' }),
  example(3, 2 * hour, { SYSLOG_IDENTIFIER: 'backup', PRIORITY: '3', _msg: 'copy to 192.0.2.9 failed' }),
  ...errorQuery.harmlessLines.map(({ program, text }, index) =>
    example(4 + index, 2 * hour, { SYSLOG_IDENTIFIER: program, PRIORITY: '3', _msg: text }),
  ),
  // Of the day before, so a real fault with the same words is still new.
  ...errorQuery.harmlessLines.map(({ program, text }, index) =>
    example(1 + index, 30 * hour, { SYSLOG_IDENTIFIER: program, PRIORITY: '3', _msg: text }),
  ),
];
// As after a crash of the machine, when it sends its lines again.
const sentTwice = exampleLines.slice(-100);
await send([
  ...cases.map(({ journalId, fields }) => ({ _MACHINE_ID: journalId, _time: momentOf(hour), ...fields })),
  ...exampleLines,
]);
await send(sentTwice);
// VictoriaLogs shows new lines after a second.
await new Promise((resolve) => setTimeout(resolve, 3000));

let wrong = 0;
for (const { journalId, fields, verdict } of cases) {
  const [count] = await ask(errorQuery.countQuery(journalId, []));
  const [group] = await ask(errorQuery.groupQuery(journalId, [], 1));
  // Each line has one of them only, and only an error is in the list.
  const kinds: [string | undefined, Verdict][] = [
    [count?.found, { pattern: group?.group_text ?? '' }],
    [count?.harmless, group ? 'none' : 'harmless'],
    [count?.unclassified, 'unclassified'],
  ];
  const found = kinds.find(([lines]) => lines === '1')?.[1] ?? 'none';
  if (isDeepStrictEqual(found, verdict)) continue;
  wrong += 1;
  console.log(JSON.stringify({ line: JSON.stringify(fields).slice(0, 200), wanted: verdict, found }));
}
console.log(`${cases.length - wrong} of ${cases.length} lines are as wanted`);

const questions = listQuestions(errorQuery);
const answers: Record<string, { query: string; rows: LogRow[] }> = {};
for (const [name, query] of Object.entries(questions)) {
  const isBefore = name === 'known';
  const until = isBefore ? new Date(now.getTime() - 24 * hour) : now;
  answers[name] = { query, rows: await ask(query, new Date(until.getTime() - 24 * hour), until) };
}
if (wrong > 0) process.exitCode = 1;
else writeFileSync(logAnswersFile, `${JSON.stringify(answers, null, 2)}\n`);
