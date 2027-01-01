import { z } from 'zod';
import { idSchema } from './formats';
import {
  addressFamilies,
  monitorAddressFamilies,
  monitorExpectations,
  monitorTypes,
  reachKinds,
  type AddressFamily,
  type MonitorAddressFamily,
  type MonitorExpectation,
  type MonitorState,
  type MonitorType,
  type ReachKind,
} from './values';

const longestHeartbeatAddress = 2000;
const readWebAddress = (text: string): URL | null => {
  const url = URL.canParse(text) ? new URL(text) : null;
  return url && ['http:', 'https:'].includes(url.protocol) ? url : null;
};

/** The messages never repeat what was entered: whoever knows this address can keep the outside check quiet. */
export const heartbeatAddressSchema = z
  .string()
  .trim()
  .max(longestHeartbeatAddress, 'This is too long for an address')
  .refine((address) => readWebAddress(address) !== null, 'Starts with https:// or http://')
  .refine((address) => {
    const url = readWebAddress(address);
    return !url || (url.username === '' && url.password === '');
  }, 'Fleet cannot use an address with a user name or password in it');

export const saveHeartbeatSchema = z.strictObject({ address: heartbeatAddressSchema });

/** How the last test signal went. */
export const heartbeatCheckSchema = z.object({ checkedAt: z.iso.datetime(), problems: z.array(z.string()) });
export type HeartbeatCheck = z.infer<typeof heartbeatCheckSchema>;

// Monitors. A target reaches other machines, so everything that is not expected in one is refused here and again after every redirect.

/** Nothing that a shell, or a quoted value in a file with settings of curl, could take for more than a letter. */
const safeAddress = /^https?:\/\/[A-Za-z0-9\-._~:/?[\]@!$&()*+,;=%]+$/;
const unsafeCharacter = /[^A-Za-z0-9\-._~:/?[\]@!$&()*+,;=%]/g;
const plainText = /^[\x21-\x7e]+$/;
const neverTyped = /["'`\\<>]/;
const nameLabel = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
/** The last part of a name is never a number, also not one such as 0x7f, which some programs read as an IP address. */
const hostNamePattern = new RegExp(`^(?:${nameLabel}\\.)*(?!\\d+$|0x[0-9a-f]*$)${nameLabel}$`);
const longestHostName = 253;
const longestTarget = 1000;
const largestPort = 65_535;
const defaultPorts: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443 };

export type HostKind = 'name' | AddressFamily;

/** Undefined for what is neither a name nor an IP address in its usual form. */
export function readHostKind(host: string): HostKind | undefined {
  if (z.ipv4().safeParse(host).success) return 'ipv4';
  if (z.ipv6().safeParse(host).success) return 'ipv6';
  return host.length <= longestHostName && hostNamePattern.test(host) ? 'name' : undefined;
}

/** A web address that can be passed on to curl, or null. Also for what a server answers as the next address. */
export function readCheckedAddress(text: string): URL | null {
  if (text.length > longestTarget || !plainText.test(text) || !URL.canParse(text)) return null;
  const url = new URL(text);
  url.hash = '';
  // A dot at the end means the same name, and would need another entry in every list.
  url.hostname = url.hostname.replace(/\.$/, '');
  if (!defaultPorts[url.protocol] || url.username || url.password || url.port === '0') return null;
  if (!readHostKind(hostOf(url))) return null;
  const encoded = url.href.replace(unsafeCharacter, (character) =>
    `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`.toUpperCase(),
  );
  return safeAddress.test(encoded) ? new URL(encoded) : null;
}

/** Without the brackets of an IPv6 address. */
export const hostOf = ({ hostname }: URL) => hostname.replace(/^\[|\]$/g, '');
export const portOf = ({ port, protocol }: URL) => (port ? Number(port) : (defaultPorts[protocol] ?? 0));

const webTargetProblem =
  'Enter a web address, such as https://shop.example.dev/health, without a user name or password';
const hostTargetProblem = 'Enter a name, such as shop.example.dev, or an IP address';
const localName = /(?:^|\.)localhost$/;

function readTarget(type: MonitorType, text: string): { target: string; host: string } | { problem: string } {
  if (!plainText.test(text) || neverTyped.test(text)) {
    return {
      problem:
        'Spaces, quotes and letters outside of English cannot be in an address. Write them in their encoded form',
    };
  }
  if (type === 'http') {
    const url = readCheckedAddress(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    return url ? { target: url.href, host: hostOf(url) } : { problem: webTargetProblem };
  }
  const host = text.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  return readHostKind(host) ? { target: host, host } : { problem: hostTargetProblem };
}

const shortestIntervalSeconds = 30;
const longestIntervalSeconds = 86_400;
/** Two tries of everything have to fit into the 30 seconds between two looks. */
export const longestTimeoutSeconds = 10;
const mostFailures = 10;
/** Beside the central machine, which always checks. The spec says that two or three places are enough. */
export const mostExtraPlaces = 4;
const longestMonitorName = 100;
const mostStatusRanges = 10;
const lowestStatus = 100;
const highestStatus = 599;
const statusRange = /^(\d{3})(?:-(\d{3}))?$/;

/** From and to, both included. Undefined for anything else than a code or a range. */
export function readStatusRange(text: string): [from: number, to: number] | undefined {
  const [, from, to = from] = statusRange.exec(text) ?? [];
  if (!from || !to || Number(from) < lowestStatus || Number(to) > highestStatus || from > to) return undefined;
  return [Number(from), Number(to)];
}
export const isExpectedStatus = (status: number, expected: readonly string[]) =>
  expected.some((text) => {
    const range = readStatusRange(text);
    return range !== undefined && status >= range[0] && status <= range[1];
  });
export const usualStatus: readonly string[] = ['200-299'];

/** What a monitor checks and from where, as the form sends it and as a try takes it. The target comes out in one spelling. */
const monitorCheckFields = {
  type: z.enum(monitorTypes),
  target: z.string().trim().min(1, 'Enter what to check').max(longestTarget, 'This is too long'),
  port: z.int().min(1).max(largestPort).nullable(),
  addressFamily: z.enum(monitorAddressFamilies),
  expect: z.enum(monitorExpectations),
  expectedStatus: z
    .array(
      z
        .string()
        .refine((text) => readStatusRange(text) !== undefined, 'Use codes such as 200, or ranges such as 200-299'),
    )
    .max(mostStatusRanges),
  followRedirects: z.boolean(),
  verifyTls: z.boolean(),
  reach: z.enum(reachKinds),
  timeoutSeconds: z.int().min(1).max(longestTimeoutSeconds),
  /** The machines that check beside the central one. */
  placeIds: z.array(idSchema).max(mostExtraPlaces),
};

interface CheckedFields {
  type: MonitorType;
  target: string;
  port: number | null;
  addressFamily: MonitorAddressFamily;
  expect: MonitorExpectation;
  expectedStatus: string[];
  reach: ReachKind;
}

function settleTarget<Fields extends CheckedFields>(fields: Fields, context: z.RefinementCtx): Fields {
  const refuse = (path: keyof CheckedFields, message: string) => {
    context.addIssue({ code: 'custom', path: [path], message });
    return z.NEVER;
  };
  const { type, reach, expect } = fields;
  const read = readTarget(type, fields.target);
  if ('problem' in read) return refuse('target', read.problem);
  const { target, host } = read;
  const kind = readHostKind(host);
  if (localName.test(host)) return refuse('target', 'This is the machine itself, from wherever it is checked');
  if (kind === 'name' && reach === 'internet' && !host.includes('.')) {
    return refuse('target', 'Visitors on the internet need the whole name, such as shop.example.dev');
  }
  if (type === 'tcp' && fields.port === null) return refuse('port', 'Enter the port');
  if (type === 'http' && fields.expectedStatus.length === 0) return refuse('expectedStatus', 'Enter at least one code');
  if (type !== 'tcp' && expect === 'closed') return refuse('expect', 'Only a port can be expected to be closed');
  return {
    ...fields,
    target,
    port: type === 'tcp' ? fields.port : null,
    expectedStatus: type === 'http' ? fields.expectedStatus : [],
    addressFamily: kind === 'name' || kind === undefined ? fields.addressFamily : kind,
  };
}

/** For a try: nothing is saved. */
export const monitorCheckSchema = z.strictObject(monitorCheckFields).transform(settleTarget);
export type MonitorCheck = z.infer<typeof monitorCheckSchema>;

export const saveMonitorSchema = z
  .strictObject({
    ...monitorCheckFields,
    /** Null for a new one. */
    monitorId: idSchema.nullable(),
    name: z
      .string()
      .trim()
      .min(1, 'Enter a name')
      .max(longestMonitorName, 'This is too long')
      .regex(/^[^\p{Cc}]*$/u),
    machineId: idSchema.nullable(),
    intervalSeconds: z
      .int()
      .min(shortestIntervalSeconds, 'Every 30 seconds is the most often that Fleet checks')
      .max(longestIntervalSeconds),
    failuresBeforeAlert: z.int().min(1).max(mostFailures),
  })
  .transform(settleTarget);
export type MonitorSettings = z.infer<typeof saveMonitorSchema>;

export const monitorIdSchema = z.strictObject({ monitorId: idSchema });
export const switchMonitorSchema = z.strictObject({ monitorId: idSchema, enabled: z.boolean() });
const longestPauseHours = 24 * 30;
/** No hours: the alerts go on. Exactly one of the two is set: a pause is for one monitor or for all of a machine. */
export const pauseAlertsSchema = z
  .strictObject({
    monitorId: idSchema.nullable(),
    machineId: idSchema.nullable(),
    hours: z.int().min(1).max(longestPauseHours).nullable(),
  })
  .refine(({ monitorId, machineId }) => (monitorId === null) !== (machineId === null), 'Choose a monitor or a machine');
export type AlertPause = z.infer<typeof pauseAlertsSchema>;

/** What one place found out about one address family. */
export const placeResultSchema = z.object({
  machineId: idSchema,
  placeName: z.string(),
  family: z.enum(addressFamilies),
  /** Null when this place could not check. That says nothing about the target. */
  ok: z.boolean().nullable(),
  /**
   * Why nobody waits for this result, or null. `name`: the name has no address of this family, which its name server said. `place`: this place
   * can never check it, such as its own address or without a login. That says nothing about the target, so it must not end an outage.
   */
  excludedBy: z.enum(['name', 'place']).nullable(),
  statusCode: z.number().nullable(),
  responseMs: z.number().nullable(),
  error: z.string().nullable(),
  certificateExpiresAt: z.iso.datetime().nullable(),
});
export type PlaceResult = z.infer<typeof placeResultSchema>;

/** In the job. The check was settled when it was queued. */
export const monitorTrySchema = z.object({
  check: z.object(monitorCheckFields),
  results: z.array(placeResultSchema).nullable(),
});

export interface MonitorTry {
  isFinished: boolean;
  /** Why it did not work at all, or null. */
  problem: string | null;
  results: PlaceResult[];
}

export interface PlaceChoice {
  id: string;
  name: string;
  city: string | null;
  isHome: boolean;
  /** One of those far apart from each other. */
  isSuggested: boolean;
}

export interface MonitorSuggestion {
  name: string;
  type: MonitorType;
  target: string;
  port: number | null;
  reach: ReachKind;
  machineId: string;
  machineName: string;
}

export interface MonitorChoices {
  /** Null until the machine that Fleet runs on is registered. */
  centralName: string | null;
  places: PlaceChoice[];
  machines: { id: string; name: string }[];
  suggestions: MonitorSuggestion[];
}

/** The days over which the page says how often a monitor was up. */
export const uptimeDays = [1, 7, 30, 90] as const;

export interface UptimeShare {
  days: (typeof uptimeDays)[number];
  /** Ready to show. Null without a result. */
  upPercent: string | null;
  /** The part of the checks that no place could make, which the other number leaves out. */
  unknownPercent: string | null;
}

export interface ShownPlace {
  name: string;
  state: 'ok' | 'failed' | 'unknown' | 'excluded';
  /** What it found, in words. */
  text: string;
  responseMs: number | null;
  /** Over the last day. */
  averageMs: number | null;
}

export interface ShownFamily {
  family: AddressFamily;
  /** Null before the first check. */
  state: MonitorState | null;
  since: string | null;
  checkedAt: string | null;
  /** It failed just now, and another look has to confirm it. */
  isConfirming: boolean;
  places: ShownPlace[];
  uptime: UptimeShare[];
  certificate: { expiresAt: string; isSoon: boolean } | null;
}

export interface ShownIncident {
  id: string;
  family: AddressFamily;
  startedAt: string;
  /** Null while it lasts. */
  endedAt: string | null;
  duration: string;
  places: string[];
  cause: string | null;
}

export interface ShownMonitor {
  id: string;
  name: string;
  machine: { id: string; name: string } | null;
  enabled: boolean;
  /** Why no alert is sent now, or null. */
  pause: string | null;
  /** The owner has paused the alerts, and can let them go on. */
  isPausedByOwner: boolean;
  settings: MonitorSettings;
  families: ShownFamily[];
  incidents: ShownIncident[];
}

export interface UptimePage {
  monitors: ShownMonitor[];
  hasHeartbeat: boolean;
  isScheduleOn: boolean;
  /** Why the last look at the monitors did not work, or null. */
  problem: string | null;
  isCentralRegistered: boolean;
}

/** From this many days before its end on, a certificate should have been renewed. */
export const certificateWarningDays = 14;

/** How its outage is told. A port that should be closed is not down when it is open. */
export const wordOutage = ({ expect }: Pick<MonitorSettings, 'expect'>) =>
  expect === 'closed'
    ? { label: 'Open', is: 'is open, and it should be closed', isOver: 'is closed again', lasted: 'open' }
    : { label: 'Down', is: 'is down', isOver: 'works again', lasted: 'down' };

/** What is checked, in one line. */
export function describeMonitorTarget({
  type,
  target,
  port,
  expect,
}: Pick<MonitorSettings, 'type' | 'target' | 'port' | 'expect'>) {
  if (type === 'http') return target;
  if (type === 'ping') return `Ping of ${target}`;
  return `Port ${port} of ${target}${expect === 'closed' ? ', expected closed' : ''}`;
}
