import { portOf } from '../../shared';
import { shellQuote } from '../../shared/shellQuote';
import type { Probe, ProbeAnswer, SeenAddress } from './place';

/**
 * What another machine runs. The script is fixed, and everything about a target comes in through standard input. It uses only what a server has,
 * installs nothing, and says so when a program is missing. Each answer is one line, as soon as it is known:
 *
 * - `A <number> <usable|own|no_route> <address>` for each address, and `E <number>` after the last one
 * - `T <number> <open|refused|silent|unreachable> <milliseconds>`
 * - `P <number> <what ping said, in one line>`
 * - `H <number> <status> <seconds> <exit code of curl> <address of the redirect>`
 * - `M <number>` when the program for it is missing
 */
const script = String.raw`
export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin"
now() { if [ -n "$EPOCHREALTIME" ]; then echo $((\${EPOCHREALTIME/[.,]/} / 1000)); else date +%s%3N; fi; }
show_route() {
  local route
  route=$(ip route get "$2" 2>&1)
  case "$route" in
    local\ *) echo "A $1 own $2" ;;
    *nreachable*|*"No route"*|*prohibit*) echo "A $1 no_route $2" ;;
    *) echo "A $1 usable $2" ;;
  esac
}
find_addresses() {
  local address kind rest
  case "$2" in
    *:*) show_route "$1" "$2" ;;
    *) { timeout 5 getent ahostsv4 "$2"; timeout 5 getent ahostsv6 "$2"; } | while read -r address kind rest; do
         case "$address" in ::ffff:*) continue ;; esac
         [ "$kind" = STREAM ] && show_route "$1" "$address"
       done ;;
  esac
  echo "E $1"
}
try_port() {
  local started result answer
  started=$(now)
  result=$(timeout "$4" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$2" "$3" 2>&1)
  case $? in
    0) answer=open ;;
    124) answer=silent ;;
    *) case "$result" in
         *refused*) answer=refused ;;
         *"Network is unreachable"*) answer=unreachable ;;
         *) answer=silent ;;
       esac ;;
  esac
  echo "T $1 $answer $(($(now) - started))"
}
try_ping() {
  command -v ping >/dev/null || { echo "M $1"; return; }
  echo "P $1 $(ping -n -q -c 3 -i 0.3 -w "$3" "$2" 2>&1 | tr '\n' ' ')"
}
settings=
numbers=
while IFS= read -r line; do
  case "$line" in
    L\ *) set -f; set -- $line; find_addresses "$2" "$3" & ;;
    T\ *) set -f; set -- $line; try_port "$2" "$3" "$4" "$5" & ;;
    P\ *) set -f; set -- $line; try_ping "$2" "$3" "$4" & ;;
    N\ *) numbers="$numbers \${line#N }" ;;
    *) settings="$settings$line"$'\n' ;;
  esac
done
if [ -n "$settings" ]; then
  if command -v curl >/dev/null; then
    version=$(curl --version); version=\${version#curl }; version=\${version%% *}
    exit_code=0
    [ "$(printf '%s\n' 7.75 "$version" | sort -V | head -n 1)" = 7.75 ] && exit_code='%{exitcode}'
    # curl writes sign by sign, and the other answers come in between. The loop passes on whole lines.
    printf '%s' "\${settings//^EXIT^/$exit_code}" | curl -q --config - 2>&1 >/dev/null |
      while IFS= read -r line; do printf '%s\n' "$line"; done
  else
    for number in $numbers; do echo "M $number"; done
  fi
fi
wait
`.replaceAll('\\${', '${');

export const batchCommand = `bash -c ${shellQuote(script)}`;

/** One thing to ask, with the number that comes back in the answer. */
export type Question = { number: number } & ({ lookup: string } | { probe: Probe });

const mostBodyBytes = 1_000_000;
const inSeconds = (milliseconds: number) => Math.max(milliseconds / 1000, 0.1).toFixed(1);
/** What may stand in a line of the input. The targets were checked before, and this is the last look before they leave. */
const safeWord = /^[A-Za-z0-9\-._~:/?[\]@!$&()*+,;=%]+$/;

function checked(text: string): string {
  if (!safeWord.test(text)) throw new Error('A target has a character that must not leave Fleet');
  return text;
}

/** For `curl --config -`, where a quote or a new line in a value would begin another setting. */
function webSettings(
  number: number,
  { url, address, verifyTls, timeoutMilliseconds }: Extract<Probe, { type: 'http' }>,
) {
  const host = url.hostname;
  const target = address.includes(':') ? `[${address}]` : address;
  return [
    `url = "${checked(url.href)}"`,
    // The address that was looked at, and never what DNS says a moment later.
    `connect-to = "${checked(`${host}:${portOf(url)}:${target}:${portOf(url)}`)}"`,
    'globoff',
    'http1.1',
    'proto = "=http,https"',
    'noproxy = "*"',
    'user-agent = "Fleet"',
    `max-time = ${inSeconds(timeoutMilliseconds)}`,
    `max-filesize = ${mostBodyBytes}`,
    `limit-rate = ${mostBodyBytes}`,
    'output = "/dev/null"',
    ...(verifyTls ? [] : ['insecure']),
    String.raw`write-out = "%{stderr}H ${number} %{http_code} %{time_starttransfer} ^EXIT^ %{redirect_url}\n"`,
  ];
}

export function writeBatchInput(questions: readonly Question[]): string {
  const lines: string[] = [];
  const web: string[][] = [];
  for (const question of questions) {
    const { number } = question;
    if ('lookup' in question) {
      lines.push(`L ${number} ${checked(question.lookup)}`);
      continue;
    }
    const { probe } = question;
    const address = checked(probe.address);
    if (probe.type === 'tcp') {
      lines.push(`T ${number} ${address} ${probe.port} ${inSeconds(probe.timeoutMilliseconds)}`);
    } else if (probe.type === 'ping') {
      lines.push(`P ${number} ${address} ${Math.ceil(probe.timeoutMilliseconds / 1000)}`);
    } else {
      lines.push(`N ${number}`);
      web.push(webSettings(number, probe));
    }
  }
  const settings = web.flatMap((one, index) => (index === 0 ? one : ['next', ...one]));
  const general = web.length > 0 ? ['parallel', 'silent'] : [];
  return [...lines, ...general, ...settings, ''].join('\n');
}

const curlProblems: Readonly<Record<string, string>> = {
  6: 'The name has no address',
  7: 'The connection was refused or did not get there',
  28: 'No answer in time',
  35: 'No HTTPS connection was possible',
  52: 'The connection was closed without an answer',
  56: 'The connection was cut off',
  60: 'The certificate is not valid for this name, has expired, or is not from a known authority',
};
const received = /(\d+) received/;
const roundTrip = /= [\d.]+\/([\d.]+)\//;

/** From what ping prints, on every machine. One answer out of three is enough. */
export function readPing(text: string): ProbeAnswer {
  const count = received.exec(text)?.[1];
  if (count === undefined) return { kind: 'excluded', reason: 'The program ping does not work here' };
  if (count === '0') return { kind: 'failed', reason: 'No answer in time' };
  const average = roundTrip.exec(text)?.[1];
  return { kind: 'answered', responseMs: average === undefined ? null : Math.round(Number(average)) };
}

export type AnswerLine =
  | { number: number; address: SeenAddress }
  | { number: number; isLastAddress: true }
  | { number: number; answer: ProbeAnswer };

const portAnswers: Readonly<Record<string, ProbeAnswer>> = {
  refused: { kind: 'failed', reason: 'The connection was refused' },
  silent: { kind: 'failed', reason: 'No answer in time' },
  unreachable: { kind: 'unknown', reason: 'This machine has no connection to this network' },
};

/** Undefined for a line that is no answer. The other machine decides what it sends, so nothing else is taken over. */
export function readAnswerLine(line: string): AnswerLine | undefined {
  const [, kind, digits, rest = ''] = /^([AETPHM]) (\d{1,9})(?: (.*))?$/.exec(line) ?? [];
  const number = Number(digits);
  if (kind === 'E') return { number, isLastAddress: true };
  if (kind === 'M')
    return { number, answer: { kind: 'excluded', reason: 'The program for it is not on this machine' } };
  if (kind === 'P') return { number, answer: readPing(rest) };
  if (kind === 'A') {
    const [, route, address] = /^(usable|own|no_route) ([0-9a-f.:]{2,45})$/.exec(rest) ?? [];
    if (!route || !address) return undefined;
    const family = address.includes(':') ? 'ipv6' : 'ipv4';
    return { number, address: { address, family, route: route as SeenAddress['route'] } };
  }
  if (kind === 'T') {
    const [, answer = '', milliseconds] = /^(open|refused|silent|unreachable) (\d{1,7})$/.exec(rest) ?? [];
    if (answer === 'open') return { number, answer: { kind: 'answered', responseMs: Number(milliseconds) } };
    const known = portAnswers[answer];
    return known && { number, answer: known };
  }
  const [, status, seconds, code = '', redirectTo] = /^(\d{3}) ([\d.]+) (\d*) ?(.*)$/.exec(rest) ?? [];
  if (kind !== 'H' || !status) return undefined;
  if (Number(status) === 0) {
    return { number, answer: { kind: 'failed', reason: curlProblems[code] ?? `No usable answer (curl ${code})` } };
  }
  const answer: ProbeAnswer = {
    kind: 'answered',
    responseMs: Math.round(Number(seconds) * 1000),
    statusCode: Number(status),
    redirectTo: redirectTo || null,
  };
  return { number, answer };
}
