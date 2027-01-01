import { portOf } from '../../shared';
import { shellQuote } from '../../shared/shellQuote';
import { createUnusedName, type Probe, type ProbeAnswer, type SeenAddress } from './place';

/** More than Fleet accepts as the address of a redirect, so a longer one is still refused. Otherwise some of them would fill the limit of the output. */
const mostLineCharacters = 1500;

/**
 * What another machine runs. The script is fixed, and everything about a target comes in through standard input. It uses only what a server has,
 * installs nothing, and says so when a program is missing. It answers until its input ends, so that one SSH session is enough for all questions of
 * a round: the websites that came in start with each line `G`. Each answer is one line, as soon as it is known:
 *
 * - `A <number> <usable|own|no_route> <address>` for each address, and `E <number> <found|none|broken|silent> <yes|no: has IPv6>` after the last one: `none` when
 *   the name server said that there is none, `broken` without an answer although there is one for other names, and `silent` without any
 * - `T <number> <open|refused|silent|unreachable> <milliseconds>`
 * - `P <number> <what ping said, in one line>`
 * - `H <number> <status> <seconds> <exit code of curl, or - before curl 7.75> <bytes of the page> <bytes of the headers> <seconds in all> <limit in seconds> <address of the redirect>`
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
# The number of the outcome in the answer of the name server with that of the records, and nothing without an answer. getent does not say why it has nothing.
ask_name_server() {
  local rest packet='\x46\x4c\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00' label server code= servers
  while IFS= read -r -d . label; do packet="$packet$(printf '\\x%02x' "\${#label}")$label"; done < <(printf '%s.' "$1")
  packet="$packet"'\x00\x00\x01\x00\x01'
  servers=$(while read -r label server rest; do [ "$label" = nameserver ] && echo "\${server%%%*}"; done </etc/resolv.conf | head -n 2)
  for server in \${servers:-127.0.0.1}; do
    # dd, because the shell would send a packet in two parts when a length is the sign for a new line.
    code=$({ printf '%b' "$packet" | dd ibs=512 obs=512 >&3; timeout 2 head -c 8 <&3 | od -An -tu1; } 2>/dev/null 3<>"/dev/udp/$server/53")
    set -- "$1" $code
    code=
    [ $# = 9 ] && code="$(($5 % 16)) $(($8 * 256 + $9))"
    case "$code" in 0\ *|3\ *) break ;; esac
  done 2>/dev/null
  echo "$code"
}
show_addresses() {
  local address kind rest
  while read -r address kind rest; do
    case "$address" in ::ffff:*) continue ;; esac
    [ "$kind" = STREAM ] && { outcome=found; show_route "$1" "$address"; }
  done < <(timeout 5 getent ahostsv4 "$2" & timeout 5 getent ahostsv6 "$2" & wait)
}
find_addresses() {
  local codes outcome=none six=no
  [ -n "$(cat /proc/net/if_inet6 2>/dev/null)" ] && six=yes
  case "$2" in
    *:*) show_route "$1" "$2"; echo "E $1 found yes"; return ;;
  esac
  show_addresses "$1" "$2"
  if [ "$outcome" = none ]; then
    codes=$(echo "name $(ask_name_server "$2")" & echo "other $(ask_name_server "$3")" & wait)
    case "$codes" in
      # There are records, so getent only got no answer a moment ago.
      *"name 0 "[1-9]*) show_addresses "$1" "$2" ;;
      *"name 0 "*|*"name 3 "*) ;;
      *"other 0 "*|*"other 3 "*) outcome=broken ;;
      *) outcome=silent ;;
    esac
  fi
  echo "E $1 $outcome $six"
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
ask_websites() {
  local version exit_code=- number
  if command -v curl >/dev/null; then
    version=$(curl --version); version=\${version#curl }; version=\${version%% *}
    [ "$(printf '%s\n' 7.75 "$version" | sort -V | head -n 1)" = 7.75 ] && exit_code='%{exitcode}'
    # curl writes sign by sign, and the other answers come in between. The loop passes on whole lines.
    printf '%s' "\${1//^EXIT^/$exit_code}" | curl -q --config - 2>&1 >/dev/null |
      while IFS= read -r line; do printf '%s\n' "\${line:0:${mostLineCharacters}}"; done
  else
    for number in $2; do echo "M $number"; done
  fi
}
settings=
numbers=
while IFS= read -r line; do
  case "$line" in
    L\ *) set -f; set -- $line; find_addresses "$2" "$3" "$4" & ;;
    T\ *) set -f; set -- $line; try_port "$2" "$3" "$4" "$5" & ;;
    P\ *) set -f; set -- $line; try_ping "$2" "$3" "$4" & ;;
    N\ *) numbers="$numbers \${line#N }" ;;
    G) ask_websites "$settings" "$numbers" & settings=; numbers= ;;
    *) settings="$settings$line"$'\n' ;;
  esac
done
wait
`.replaceAll('\\${', '${');

export const batchCommand = `bash -c ${shellQuote(script)}`;

/** One thing to ask, with the number that comes back in the answer. */
export type Question = { number: number } & ({ lookup: string } | { probe: Probe });

const mostBodyBytes = 1_000_000;
/** About what browsers take, and below what curl does. */
export const mostHeaderBytes = 256 * 1024;
/** For one curl, which opens only 50 connections at once by itself. The others would wait for those that hang. */
const mostWebsitesAtOnce = 100;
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
  const limit = inSeconds(timeoutMilliseconds);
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
    `max-time = ${limit}`,
    `max-filesize = ${mostBodyBytes}`,
    `limit-rate = ${mostBodyBytes}`,
    'output = "/dev/null"',
    ...(verifyTls ? [] : ['insecure']),
    String.raw`write-out = "%{stderr}H ${number} %{http_code} %{time_starttransfer} ^EXIT^ %{size_download} %{size_header} %{time_total} ${limit} %{redirect_url}\n"`,
  ];
}

export function writeBatchInput(questions: readonly Question[]): string {
  const lines: string[] = [];
  const web: { number: number; settings: string[] }[] = [];
  for (const question of questions) {
    const { number } = question;
    if ('lookup' in question) {
      lines.push(`L ${number} ${checked(question.lookup)} ${createUnusedName()}`);
      continue;
    }
    const { probe } = question;
    const address = checked(probe.address);
    if (probe.type === 'tcp') {
      lines.push(`T ${number} ${address} ${probe.port} ${inSeconds(probe.timeoutMilliseconds)}`);
    } else if (probe.type === 'ping') {
      lines.push(`P ${number} ${address} ${Math.ceil(probe.timeoutMilliseconds / 1000)}`);
    } else {
      web.push({ number, settings: webSettings(number, probe) });
    }
  }
  for (let first = 0; first < web.length; first += mostWebsitesAtOnce) {
    const group = web.slice(first, first + mostWebsitesAtOnce);
    lines.push(
      ...group.map(({ number }) => `N ${number}`),
      'parallel',
      `parallel-max = ${mostWebsitesAtOnce}`,
      'silent',
    );
    lines.push(...group.flatMap(({ settings }, index) => (index === 0 ? settings : ['next', ...settings])), 'G');
  }
  return [...lines, ''].join('\n');
}

const timeIsOver = '28';
const curlProblems: Readonly<Record<string, string>> = {
  6: 'The name has no address',
  7: 'The connection was refused or did not get there',
  [timeIsOver]: 'No answer in time',
  35: 'No HTTPS connection was possible',
  52: 'The connection was closed without an answer',
  56: 'The connection was cut off',
  60: 'The certificate is not valid for this name, has expired, or is not from a known authority',
};
export const tooManyHeaders = 'It sends more headers than a browser takes';
/** Everything came, or the page is larger than what Fleet reads of it. */
const wholeAnswers: readonly number[] = [0, 63];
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

const lookupOutcomes = ['found', 'none', 'broken', 'silent'] as const;
export type LookupOutcome = (typeof lookupOutcomes)[number];

export type AnswerLine =
  | { number: number; address: SeenAddress }
  | { number: number; lookup: LookupOutcome; isWithoutIpv6: boolean }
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
  if (kind === 'E') {
    const [word, six] = rest.split(' ');
    const lookup = lookupOutcomes.find((outcome) => outcome === word);
    return lookup && { number, lookup, isWithoutIpv6: six === 'no' };
  }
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
  const [, status, seconds, exitCode = '', pageBytes, headerBytes, total, limit, redirectTo] =
    /^(\d{3}) ([\d.]+) (\d+|-) (\d+) (\d+) ([\d.]+) ([\d.]+) ?(.*)$/.exec(rest) ?? [];
  if (kind !== 'H' || !status) return undefined;
  const code = exitCode === '-' ? (Number(total) >= Number(limit) ? timeIsOver : '0') : exitCode;
  if (Number(headerBytes) > mostHeaderBytes) return { number, answer: { kind: 'failed', reason: tooManyHeaders } };
  // curl has a status from the first line on, also when the headers never end or nothing follows them.
  const isCutShort = Number(pageBytes) === 0 && !wholeAnswers.includes(Number(code));
  if (Number(status) === 0 || isCutShort) {
    return {
      number,
      answer: {
        kind: 'failed',
        reason: curlProblems[code] ?? `No usable answer${code === '0' ? '' : ` (curl ${code})`}`,
      },
    };
  }
  const answer: ProbeAnswer = {
    kind: 'answered',
    responseMs: Math.round(Number(seconds) * 1000),
    statusCode: Number(status),
    redirectTo: redirectTo || null,
  };
  return { number, answer };
}
