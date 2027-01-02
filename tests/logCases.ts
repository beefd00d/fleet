import type { LogRow } from '../src/server/integrations/victoriaLogs';

/** What Fleet must make of a line: an error with this text of its group, a line without a level, or one that counts for nothing. */
export type Verdict = { pattern: string } | 'harmless' | 'unclassified' | 'none';
export interface LogCase {
  fields: LogRow;
  verdict: Verdict;
}

const fromContainer = (text: string, verdict: Verdict, more: LogRow = {}): LogCase => ({
  // Docker gives PRIORITY 3 to all that an app writes to its error stream, so it must change nothing.
  fields: { _msg: text, CONTAINER_ID: '0123456789ab', CONTAINER_NAME: 'shop-web-1', PRIORITY: '3', ...more },
  verdict,
});
const error = (text: string, pattern = text, more?: LogRow) => fromContainer(text, { pattern }, more);
const other = (text: string) => fromContainer(text, 'none');
const unclassified = (text: string, more?: LogRow) => fromContainer(text, 'unclassified', more);
const fromSystem = (text: string, priority: string, verdict: Verdict, more: LogRow = {}): LogCase => ({
  fields: { _msg: text, SYSLOG_IDENTIFIER: 'backup', PRIORITY: priority, ...more },
  verdict,
});
const vsockText = 'Failed to query local AF_VSOCK CID: Cannot assign requested address';
const generatorText = '/usr/lib/systemd/system-generators/systemd-ssh-generator failed with exit status 1.';
const ofGenerator = { SYSLOG_IDENTIFIER: 'systemd-ssh-generator' };
const ofSystemd = { SYSLOG_IDENTIFIER: '(sd-exec-' };
const placeholders = (text: string, pattern: string) => error(`ERROR ${text}`, `ERROR ${pattern}`);

const long = 'x'.repeat(16_000);
const escape = '\u001B';

/** Lines of real loggers, and lines that only look like errors. `tests/recordLogAnswers.ts` tries them on VictoriaLogs. */
export const logCases: readonly LogCase[] = [
  error('level=error msg="boom" id=1', 'boom'),
  error('ts=1 caller=x.go:1 level=error err="no route"', 'ts=<N> caller=x.go:<N> level=error err="no route": no route'),
  error('time="2027-01-01T00:00:00Z" level=fatal msg="disk full"', 'disk full'),
  error('level="error" msg=quoted', 'quoted'),
  other('level=info msg="0 errors found"'),
  other('msg="level=error" level=info'),
  other('level=info msg="x level=error y"'),
  unclassified('0 errors found'),
  unclassified('Error rate 0%'),
  unclassified('loglevel_error=1'),
  unclassified('errorlevel=error'),

  error('{"level":"error","msg":"json boom"}', 'json boom'),
  error('{"level":"error","msg":"no answer","err":"timeout after 30 s"}', 'no answer: timeout after <N> s'),
  error('{"level":50,"msg":"pino boom"}', 'pino boom'),
  error('{"severity":"ERROR","message":"cloud"}', 'cloud'),
  error('{"log.level":"error","message":"elastic"}', 'elastic'),
  error('{"log":{"level":"error"},"message":"nested"}', 'nested'),
  error('{"lvl":"eror","msg":"log15"}', 'log15'),
  error('{"levelname":"CRITICAL","message":"python"}', 'python'),
  other('{"level":30,"msg":"pino fine"}'),
  other('{"level":"warn","msg":"ERROR in the text"}'),
  other(String.raw`{"level":"info","msg":"got \"level\":\"error\" from a client"}`),
  other('{"level":"info","msg":"level=error"}'),
  unclassified('{"msg":"level=error"}'),
  unclassified('{"data":{"level":"error"},"msg":"inside"}'),
  unclassified('received {"level":"error"} from a client'),

  error('[ERROR] bracket'),
  error('[error] bracket'),
  error('FATAL out of memory'),
  error('error: with a colon'),
  error('Error: Cannot find module x'),
  error('ERROR:root:python'),
  error('nginx: [emerg] bind() failed'),
  error('2027-01-01 12:00:00.000 UTC [12] ERROR:  no such table', '<DATETIME> UTC [<N>] ERROR:  no such table'),
  error('2027/01/01 12:00:00 [error] 12#12: *1 open() failed', '<DATETIME> [error] <N>#<N>: *<N> open() failed'),
  error('2027-01-01 12:00:00,123 - app.db - ERROR - lost', '<DATETIME> - app.db - ERROR - lost'),
  error('2027-01-01 12:00:00.123 ERROR 1 --- [main] x.App : y', '<DATETIME> ERROR <N> --- [main] x.App : y'),
  error('[2027-01-01 12:00:00] production.ERROR: laravel', '[<DATETIME>] production.ERROR: laravel'),
  error('[12:00:00] [main/ERROR]: game', '[<TIME>] [main/ERROR]: game'),
  error(`${escape}[90m2027-01-01T12:00:00Z${escape}[0m ${escape}[31mERR${escape}[0m color`, '<DATETIME> ERR color'),
  error('E0101 12:00:00.123456       1 main.go:12] klog', 'E<N> <TIME>       <N> main.go:<N>] klog'),
  other('I0101 12:00:00.123456       1 main.go:12] klog ERROR'),
  other('[INFO] no [ERROR] here'),
  other('INFO ERROR page shown'),
  other('2027-01-01 12:00:00,123 - app.db - INFO - ERROR page'),
  other('2027-01-01T00:00:00.000000Z 0 [Warning] [MY-010119] hm'),
  unclassified('Found 0 ERROR lines'),
  unclassified('0 ERROR lines'),
  unclassified('Retrying after ERROR from upstream'),
  unclassified('The word error is here'),
  unclassified('npm ERR! code 1'),
  unclassified('Traceback (most recent call last):'),
  unclassified('plain text'),

  // Docker cuts a line at 16 KB. The next parts count for nothing.
  error(`{"level":"error","msg":"${long}`, `{"level":"error","msg":"${long}`.slice(0, 500), {
    CONTAINER_PARTIAL_ORDINAL: '1',
  }),
  unclassified(`{"msg":"${long}`, { CONTAINER_PARTIAL_ORDINAL: '1' }),
  fromContainer('ERROR of the second part', 'none', { CONTAINER_PARTIAL_ORDINAL: '2' }),
  error('level=error msg="<img src=x onerror=alert(1)>"', '<img src=x onerror=alert(<N>)>'),
  error('ERROR \u202Eturned\u202C \u0007 \u200Bhidden', 'ERROR  turned     hidden'),
  error(String.raw`ERROR " or * | delete ' ${'`'} \ end`),

  placeholders('of 2edfed59-3e98-4073-bbb2-28d321ca71a7', 'of <UUID>'),
  placeholders('container 729ed7dae2c7 after 12 ms', 'container <N> after <N> ms'),
  placeholders('10MB in 10ms', '<N>MB in <N>ms'),
  placeholders('192.0.2.7:8080 and [2001:db8::1]:443', '<IP4>:<N> and [<IP6>]:<N>'),
  placeholders('from 52:54:00:ab:cd:ef', 'from <MAC>'),
  placeholders('to alex@example.dev', 'to <EMAIL>'),
  placeholders('request req_8fK2nQ9xLm', 'request <ID>'),
  placeholders('at Jan  1 12:00:00', 'at <DATE> <TIME>'),
  placeholders('at 0x7ffdeadbeef', 'at <N>'),
  placeholders('user alex in /srv/app', 'user alex in /srv/app'),

  fromSystem('copy to 192.0.2.9 failed', '3', { pattern: 'copy to <IP4> failed' }),
  // On Debian 13 at each reload of systemd. Anything that differs is an error as before.
  fromSystem(vsockText, '3', 'harmless', ofGenerator),
  fromSystem(generatorText, '3', 'harmless', ofSystemd),
  fromSystem(generatorText, '3', 'harmless', { SYSLOG_IDENTIFIER: '', _COMM: '(sd-exec-' }),
  fromSystem(vsockText, '3', 'harmless', { SYSLOG_IDENTIFIER: '', _COMM: 'systemd-ssh-gen' }),
  fromSystem(vsockText, '3', { pattern: vsockText }),
  fromSystem(vsockText, '4', 'none', ofGenerator),
  fromSystem(`${vsockText}!`, '3', { pattern: `${vsockText}!` }, ofGenerator),
  fromSystem(
    'Failed to query local AF_VSOCK CID: Permission denied',
    '3',
    { pattern: 'Failed to query local AF_VSOCK CID: Permission denied' },
    ofGenerator,
  ),
  fromSystem(generatorText.replace('1.', '127.'), '3', { pattern: generatorText.replace('1.', '<N>.') }, ofSystemd),
  fromSystem(
    generatorText.replace('ssh', 'fstab'),
    '3',
    { pattern: generatorText.replace('ssh', 'fstab').replace('1.', '<N>.') },
    ofSystemd,
  ),
  error(`ERROR ${vsockText}`, `ERROR ${vsockText}`, ofGenerator),
  fromSystem('ERROR in a text that the system calls a warning', '4', 'none'),
];
