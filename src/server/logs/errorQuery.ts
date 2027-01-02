import { quoteForLogsQl } from '../integrations/victoriaLogs';

// What counts as an error, in LogsQL and in this file only. The patterns are RE2 and run in VictoriaLogs, never here, because
// the lines are the text of strangers.

/** What an ignore rule is about. Null is every machine or every service. */
export interface IgnoreRule {
  pattern: string;
  machineId: string | null;
  service: string | null;
}

/** The longest text that Fleet takes from a log, in characters. A group is one such text. */
export const longestGroupText = 500;
/** More than is shown, because numbers and IDs get shorter when they become placeholders. */
const longestReadText = 1000;

/** A container or a program can have any name that somebody gives it. */
const longestService = 200;
/** In front of the program of a system line. No name of a container can have a slash, so the two are never the same. */
export const systemServiceStart = 'system/';

const quote = quoteForLogsQl;
const listOf = (texts: readonly string[]) => texts.map(quote).join(', ');

const vsockReason =
  'systemd on Debian 13 tries to offer SSH to the host of a virtual machine, and this machine has no such connection. SSH over the network is not affected.';

/** Journal severity 0 to 3. */
const systemErrorPriorities = ['0', '1', '2', '3'];
/** In lower case. Those of loggers and databases that containers use. */
const errorLevels = [
  'error',
  'err',
  'eror',
  'fatal',
  'critical',
  'crit',
  'alert',
  'emergency',
  'emerg',
  'panic',
  'severe',
];
const otherLevels = [
  'warning',
  'warn',
  'notice',
  'information',
  'info',
  'inf',
  'log',
  'hint',
  'detail',
  'statement',
  'verbose',
  'debug',
  'dbg',
  'trace',
];
/** pino and bunyan write numbers: 50 is an error and 60 is fatal. */
const numberedErrorLevels = ['50', '60'];
/** klog and glog start a line with `E0101 12:00:00.123456`, and use F for fatal. */
const klogError = '^[EF][0-9]{4} +[0-9]{2}:[0-9]{2}:';
const klogOther = '^[IW][0-9]{4} +[0-9]{2}:[0-9]{2}:';

const levelKeys = ['level', 'severity', 'lvl', 'log.level', 'loglevel', 'log_level', 'levelname'];
const messageKeys = ['msg', 'message'];
const causeKeys = ['error', 'err', 'error.message', 'err.message'];
const wantedKeys = [...levelKeys, ...messageKeys, ...causeKeys];
const withStart = (start: string, keys: readonly string[]) => keys.map((key) => quote(`${start}${key}`)).join(', ');
const fromJson = 'json_';
const fromPairs = 'pairs_';

const isContainer = 'CONTAINER_ID:*';
/** Docker cuts a line at 16 KB. Only its first part counts, or one line would be many. */
const isLineStart = '(CONTAINER_PARTIAL_ORDINAL:"" or CONTAINER_PARTIAL_ORDINAL:=1)';
const looksLikeJson = `_msg:~${quote(String.raw`^\s*\{`)}`;

const inEachCase = (words: readonly string[]) =>
  words.flatMap((word) => [word, `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`, word.toUpperCase()]);
const containsAny = (texts: readonly string[]) => `_msg:contains_any(${listOf(texts)})`;
/**
 * Most lines have no word for an error in them. Such a line cannot be one, so the slow patterns run only on the others: on a day with
 * three million lines they took more than 30 seconds.
 */
const mayBeError = `(${containsAny([
  ...inEachCase(errorLevels),
  ...numberedErrorLevels.flatMap((level) => [`"level":${level}`, `"level": ${level}`]),
])} or _msg:~${quote(klogError)})`;
/** Whether any other line has a level. A rough look is enough: it can only change the count of the lines without one. */
const hasOtherLevel = `(${containsAny([
  ...otherLevels.map((word) => word.toUpperCase()),
  ...inEachCase(otherLevels).flatMap((word) => [`[${word}]`, `${word}:`, `${word}\t`]),
  ...levelKeys.flatMap((key) => [`${key}=`, `"${key}":`, `"${key}" :`]),
])} or _msg:~${quote(klogOther)})`;

const time = String.raw`[\[(]?\d[\dTZ:.,/+-]*[:/.-][\dTZ:.,/+-]*[\])]?(?:\s+(?:AM|PM|UTC|GMT|[A-Z]?[A-Z]?[A-Z][SD]?T))??(?:\s+\d+)??`;
/**
 * What may stand before a level: no plain words, so that the level is never taken from a sentence. The shortest way wins, and so the first
 * level. No repetition has an upper limit and the levels are in it once, because RE2 is many times slower with a large pattern.
 */
const beforeLevel = [
  time,
  // A process, a thread or a module.
  String.raw`\[[^\]]*\]`,
  String.raw`\([^)]*\)`,
  // A name or number with something after it that separates.
  String.raw`[\w./@-]+\s*[:|]`,
  String.raw`[\w./@-]+\s+-`,
  String.raw`[-|*>#]+`,
].join('|');
const anyLevel = [...errorLevels, ...otherLevels].join('|');
const startPattern = String.raw`^\s*(?:(?:${beforeLevel})\s*)*?(?:[\[(<](?:[\w .-]+/)?|\w+\.)?(?P<start_level>(?i:${anyLevel}))(?P<after_level>\W|$)`;
/** A word in lower case is a level only in brackets, before a colon, or as a column of its own. */
const isStartLevel = `(start_level:~"^[A-Z]+$" or after_level:in("]", ")", ">", ":", "\\t"))`;

/** A JSON line that Docker cut is no JSON any more. Only what stands before the first object inside can be its own level. */
const cutJsonPattern = String.raw`^\s*\{[^{]*?"(?:${levelKeys.map((key) => key.replace('.', String.raw`\.`)).join('|')})"\s*:\s*"?(?P<cut_level>\w+)`;

const someLevel = 'other';
/** Finds the level that the app wrote, in the order JSON, `key=value`, start of the line. Empty when there is none. */
const findLevel = [
  // First, because a colour code ends in a letter and would hide the word after it.
  'decolorize _msg',
  `format if (${isContainer} ${mayBeError}) "yes" as may_be_error`,
  `unpack_json if (may_be_error:* ${looksLikeJson}) from _msg fields (${listOf(wantedKeys)}) result_prefix ${quote(fromJson)}`,
  `unpack_logfmt if (may_be_error:* !${looksLikeJson}) from _msg fields (${listOf(wantedKeys)}) result_prefix ${quote(fromPairs)}`,
  `coalesce(${withStart(fromJson, levelKeys)}, ${withStart(fromPairs, levelKeys)}) as app_level`,
  `extract_regexp if (may_be_error:* app_level:"" CONTAINER_PARTIAL_ORDINAL:=1 ${looksLikeJson}) ${quote(cutJsonPattern)} from _msg`,
  `extract_regexp if (may_be_error:* app_level:"" !${looksLikeJson}) ${quote(startPattern)} from _msg`,
  `format if (start_level:* !${isStartLevel}) "" as start_level`,
  `format if (may_be_error:* app_level:"" _msg:~${quote(klogError)}) "error" as start_level`,
  `format if (may_be_error:* app_level:"" _msg:~${quote(klogOther)}) ${quote(someLevel)} as start_level`,
  'coalesce(app_level, cut_level, start_level) as app_level',
  'format if (app_level:*) "<lc:app_level>" as app_level',
  `format if (${isContainer} may_be_error:"" ${hasOtherLevel}) ${quote(someLevel)} as app_level`,
];
const isError = `(CONTAINER_ID:"" or app_level:in(${listOf([...errorLevels, ...numberedErrorLevels])}))`;

/**
 * Lines that the system calls errors and that say nothing is wrong, whatever the machine does. They are left out of the errors, counted on
 * their own, and stay on the log servers. A line has to be the same to the letter. Before adding one: take it from a real machine, and be sure
 * that it can never be the only sign of a fault.
 */
export const harmlessLines: readonly { program: string; text: string; reason: string }[] = [
  {
    program: 'systemd-ssh-generator',
    text: 'Failed to query local AF_VSOCK CID: Cannot assign requested address',
    reason: vsockReason,
  },
  {
    // The name of a process of systemd, cut by the system.
    program: '(sd-exec-',
    text: '/usr/lib/systemd/system-generators/systemd-ssh-generator failed with exit status 1.',
    reason: vsockReason,
  },
];
/** Linux cuts `_COMM` at this length. */
const longestCommand = 15;
const isHarmless = `(CONTAINER_ID:"" (${harmlessLines
  .map(
    ({ program, text }) =>
      `(_msg:=${quote(text)} (SYSLOG_IDENTIFIER:=${quote(program)} or SYSLOG_IDENTIFIER:"" _COMM:=${quote(program.slice(0, longestCommand))}))`,
  )
  .join(' or ')}))`;
const isUnclassified = `(${isContainer} app_level:"")`;

const months = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const weekday = '(?:\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? +)?';
const hex = '[0-9a-fA-F]';
/** Signs that hide or turn a text, and bytes that are none. A rule could otherwise not be compared with them. */
const misleadingSigns = String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{fffd}]+`;
const beforeNumbers: readonly (readonly [string, string])[] = [
  [misleadingSigns, ' '],
  [String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`, '<EMAIL>'],
  [String.raw`\b(?:${hex}{2}[:-]){5}${hex}{2}\b`, '<MAC>'],
  [
    String.raw`\b(?:${hex}{1,4}:){7}${hex}{1,4}\b|(?:\b${hex}{1,4}(?::${hex}{1,4})*)?::(?:${hex}{1,4}(?::${hex}{1,4})*\b)(?:%\w+)?`,
    '<IP6>',
  ],
  [String.raw`\b0x${hex}+\b`, '<N>'],
  // A JSON web token, in which digits are rare.
  [String.raw`\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?`, '<ID>'],
];
const afterNumbers: readonly (readonly [string, string])[] = [
  [String.raw`\b\d+([A-Za-z]{1,3})\b`, '<N>${1}'],
  // Letters and digits in turn, as in most random IDs. A plain name with a number has one turn.
  [String.raw`\b\w*(?:\d+[A-Za-z_]+){2,}\w*`, '<ID>'],
  [String.raw`${weekday}(?:<N>[ /-]${months}[ /-]<N>|\b${months} +<N>)`, '<DATE>'],
  [String.raw`^([EF])\d{4}\b`, '${1}<N>'],
];
const replaceAll = (steps: typeof beforeNumbers) =>
  steps.map(
    ([pattern, placeholder]) =>
      `replace_regexp if (${isError}) (${quote(pattern)}, ${quote(placeholder)}) at group_text`,
  );

/** Makes `service` and `group_text`, which together say what group a line is in. */
const findGroup = [
  // Dokploy runs apps in Swarm, where each start gives the container another end of its name.
  `copy CONTAINER_NAME as service`,
  `replace_regexp if (${isContainer}) (${quote(String.raw`\.\d+\.[a-z0-9]{25}$`)}, "") at service`,
  `coalesce(SYSLOG_IDENTIFIER, _COMM) default "unknown" as program`,
  `format if (CONTAINER_ID:"") ${quote(`${systemServiceStart}<program>`)} as service`,
  `replace_regexp if (${isError}) (${quote(misleadingSigns)}, " ") at service`,
  `extract_regexp if (${isError}) ${quote(`^(?P<service>(?s:.{0,${longestService}}))`)} from service`,
  `coalesce(${withStart(fromJson, messageKeys)}, ${withStart(fromPairs, messageKeys)}) as app_message`,
  `coalesce(${withStart(fromJson, causeKeys)}, ${withStart(fromPairs, causeKeys)}) as app_cause`,
  'format if (app_message:"") "<_msg>" as app_message',
  'format if (app_cause:* !app_cause:eq_field(app_message)) "<app_message>: <app_cause>" as app_message',
  `extract_regexp if (${isError}) ${quote(`^(?P<group_text>(?s:.{0,${longestReadText}}))`)} from app_message`,
  ...replaceAll(beforeNumbers),
  `collapse_nums if (${isError}) at group_text prettify`,
  ...replaceAll(afterNumbers),
  `extract_regexp if (${isError}) ${quote(String.raw`^\s*(?P<group_text>(?s:.{0,${longestGroupText}}))`)} from group_text`,
];

/** What VictoriaLogs saves for a line with nothing in it, as in many stack traces. */
const emptyLineText =
  'missing _msg field; see https://docs.victoriametrics.com/victorialogs/keyconcepts/#message-field';

/** All lines that can matter: those of containers, and the errors of the system. */
const linesOf = (journalId: string) =>
  `{_MACHINE_ID=${quote(journalId)}} (${isContainer} ${isLineStart} !_msg:=${quote(emptyLineText)} or CONTAINER_ID:"" PRIORITY:in(${listOf(systemErrorPriorities)}))`;

const describeRule = ({ pattern, service }: IgnoreRule) =>
  `(group_text:=${quote(pattern)}${service === null ? '' : ` service:=${quote(service)}`})`;
const isHiddenBy = (rules: readonly IgnoreRule[]) => `(${rules.map(describeRule).join(' or ')})`;

/**
 * After a crash a machine sends lines again, and a log server keeps both. The journal gives each line its time in
 * microseconds, so a line of one program with the same time and text is the same line.
 */
const countLines = 'count_uniq_hash(_time, CONTAINER_ID, SYSLOG_IDENTIFIER, _msg)';

const join = (...parts: string[]) => parts.join('\n| ');

/** One row with `found`, which is all errors but the `harmless` ones, `hidden` of them, and `unclassified`. `rules` are those for this machine. */
export const countQuery = (journalId: string, rules: readonly IgnoreRule[]) =>
  join(
    linesOf(journalId),
    ...findLevel,
    // Groups cost time, and only rules need them.
    ...(rules.length > 0 ? findGroup : []),
    `stats ${[
      `${countLines} if (${isError} !${isHarmless}) as found`,
      `${countLines} if (${isHarmless}) as harmless`,
      ...(rules.length > 0 ? [`${countLines} if (${isError} !${isHarmless} ${isHiddenBy(rules)}) as hidden`] : []),
      `${countLines} if (${isUnclassified}) as unclassified`,
    ].join(', ')}`,
  );

/** One row for each group that no rule hides and that is not harmless, with the latest first. */
export const groupQuery = (journalId: string, rules: readonly IgnoreRule[], most: number) =>
  join(
    linesOf(journalId),
    ...findLevel,
    `filter ${isError} !${isHarmless}`,
    ...findGroup,
    ...(rules.length > 0 ? [`filter !${isHiddenBy(rules)}`] : []),
    `extract_regexp ${quote(`^(?P<sample>(?s:.{0,${longestGroupText}}))`)} from _msg`,
    `stats by (service, group_text) ${countLines} as entries, min(_time) as first, max(_time) as last, row_max(_time, sample) as latest`,
    'unpack_json from latest fields (sample)',
    'fields service, group_text, entries, first, last, sample',
    'sort by (last desc, service, group_text)',
    `limit ${most}`,
  );

/** One row for each of these groups that is there. */
export const knownGroupsQuery = (journalId: string, groups: readonly { service: string; pattern: string }[]) =>
  join(
    linesOf(journalId),
    ...findLevel,
    `filter ${isError} !${isHarmless}`,
    ...findGroup,
    `filter ${isHiddenBy(groups.map((group) => ({ ...group, machineId: null })))}`,
    `stats by (service, group_text) ${countLines} as entries`,
  );

const streamsOf = (journalIds: readonly string[]) => `{_MACHINE_ID in (${listOf(journalIds)})}`;
/** Whether there is any line at all. The time range comes with the question. */
export const anyLineQuery = '* | limit 1 | fields _time';
export const lineCountQuery = '* | stats count() as lines';
export const lineCountsQuery = (journalIds: readonly string[]) =>
  join(streamsOf(journalIds), 'stats by (_MACHINE_ID) count() as lines', 'rename _MACHINE_ID as journal_id');

/** One row for each of these machines of which there is a line, with its `journal_id` and the times of the `first` and the `last`. */
export const lineTimesQuery = (journalIds: readonly string[]) =>
  join(
    streamsOf(journalIds),
    'stats by (_MACHINE_ID) min(_time) as first, max(_time) as last',
    'rename _MACHINE_ID as journal_id',
  );
