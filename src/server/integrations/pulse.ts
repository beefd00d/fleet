import { isIP } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { ExternalItem, Integration, PulseTrueNas, UsageSnapshot } from '../../shared';
import { describeAddress } from '../machines/addressScope';

/** Its key in `integration_state`, `integration_link`, `snapshot` and `discovered_item`. */
export const pulseKey = 'pulse';

const answerMilliseconds = 10_000;
const retryPausesMilliseconds = [1000, 4000];
const longestText = 200;
const longestAlert = 500;
/** The most that Pulse gives at once. */
const itemsPerPage = 100;
/** Far more machines than one owner has. An answer that never ends must not fill the memory. */
const mostPages = 20;
const millisecondsPerSecond = 1000;
const highestPercent = 100;

const unauthorizedStatus = 401;
const forbiddenStatus = 403;
export const notFoundStatus = 404;
const temporaryStatuses: readonly number[] = [408, 429];
const firstServerErrorStatus = 500;

/** The message is a sentence for the owner, without secrets. */
export class PulseError extends Error {
  constructor(
    message: string,
    /** Null when there was no answer that Fleet can use. */
    readonly status: number | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  /** False when Pulse is away or busy, which says nothing about the token. */
  get wasRefused() {
    return this.status !== null && this.status < firstServerErrorStatus && !temporaryStatuses.includes(this.status);
  }
}

interface Question {
  address: string;
  token: string;
  path: string;
  signal: AbortSignal;
  request?: { method: 'POST' | 'PUT' | 'DELETE'; body?: object };
  limitMilliseconds?: number;
}

/** Asks Pulse once. Throws a `PulseError` when that fails. */
export async function askPulse({
  address,
  token,
  path,
  signal,
  request,
  limitMilliseconds = answerMilliseconds,
}: Question): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(address + path, {
      headers: { 'X-API-Token': token, 'Content-Type': 'application/json' },
      ...(request && { method: request.method, body: request.body ? JSON.stringify(request.body) : null }),
      // The token must not follow to another address.
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(limitMilliseconds)]),
    });
    // Never the text of a refusal, because it could repeat what was sent.
    if (response.ok) return parseJson(await response.text());
  } catch (error) {
    signal.throwIfAborted();
    throw new PulseError('Pulse cannot be reached', null, { cause: error });
  }
  const { status } = response;
  if (status === unauthorizedStatus) throw new PulseError("Pulse does not accept Fleet's token", status);
  if (status === forbiddenStatus)
    throw new PulseError("Fleet's token does not have enough permissions in Pulse", status);
  throw new PulseError(`Pulse responded with HTTP ${status}`, status);
}

/** Null for anything else, which no schema here accepts. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function readAnswer<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.infer<Schema> {
  const { success, data, error } = schema.safeParse(answer);
  if (success) return data;
  const field = error.issues[0]?.path.join('.');
  throw new PulseError(`Pulse sent a response that Fleet does not recognize${field ? `, at ${field}` : ''}`);
}

const cutTo = (longest: number) => (text: string) => text.replace(/\p{C}/gu, '').slice(0, longest);
/** Machines choose their names themselves, so they are cut and have nothing invisible in them. */
export const shownText = z.string().transform(cutTo(longestText));
/** One strange value of one machine must not hide all others, so it counts as unknown. */
export const orNull = <Schema extends z.ZodType>(schema: Schema) =>
  schema
    .nullish()
    .transform((value) => value ?? null)
    .catch(null);
export const amount = orNull(z.number().nonnegative());
/** A longer one is no uptime, and the start of the machine would not be a date. */
const longestUptimeSeconds = 100 * 366 * 86_400;
export const uptimeAmount = orNull(z.number().nonnegative().max(longestUptimeSeconds));
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const moment = orNull(z.iso.datetime({ offset: true }).transform((text) => new Date(text).toISOString()));

const networkSchema = z.object({
  name: shownText,
  addresses: orNull(z.array(z.string())),
  // Pulse leaves out a counter that is 0.
  rxBytes: counter.default(0),
  txBytes: counter.default(0),
});
const resourceSchema = z.object({
  id: z.string().min(1).max(longestText),
  type: z.string(),
  name: shownText,
  status: z.string(),
  lastSeen: moment,
  uptime: uptimeAmount,
  identity: orNull(z.object({ ipAddresses: orNull(z.array(z.string())) })),
  metrics: orNull(
    z.object({
      cpu: orNull(z.object({ percent: amount })),
      memory: orNull(z.object({ used: amount, total: amount })),
      disk: orNull(z.object({ used: amount, total: amount })),
    }),
  ),
  agent: orNull(
    z.object({
      agentId: orNull(shownText),
      agentVersion: orNull(shownText),
      lastReportAt: moment,
      osName: orNull(shownText),
      osVersion: orNull(shownText),
      cpuCount: orNull(z.number().int().positive()),
      uptimeSeconds: uptimeAmount,
      networkInterfaces: orNull(z.array(networkSchema)),
      defaultGateways: orNull(z.array(z.object({ interface: z.string() }))),
    }),
  ),
  proxmox: orNull(z.object({ nodeName: orNull(shownText), pveVersion: orNull(shownText) })),
});
type Resource = z.infer<typeof resourceSchema>;
const pageSchema = z.object({ data: z.array(z.unknown()), meta: z.object({ totalPages: z.number() }) });

const alertSchema = z.object({
  id: z.string().transform(cutTo(longestAlert)),
  level: z.string(),
  message: z.string().transform(cutTo(longestAlert)),
  resourceId: orNull(z.string()),
  node: orNull(z.string()),
  startTime: moment,
  metadata: orNull(z.object({ hostId: orNull(z.string()), agentId: orNull(z.string()) })),
});
type Alert = z.infer<typeof alertSchema>;
const alertsSchema = z.array(alertSchema).nullable();

/** What `snapshot` keeps about a machine. */
export interface PulseSnapshot extends UsageSnapshot {
  /** When the machine itself reported last. Pulse repeats the numbers of a machine that is silent. */
  reportedAt: string | null;
  threads: number | null;
  /** The interface through which the machine reaches the internet. */
  gatewayInterface: string | null;
  /** Only for a TrueNAS system. The last answer stays while Pulse has no new one. */
  trueNas?: PulseTrueNas | null;
}

/** For a machine that Pulse no longer knows. */
export const unknownToPulse: PulseSnapshot = {
  isUp: null,
  cpuPercent: null,
  memoryUsedBytes: null,
  memoryTotalBytes: null,
  diskUsedBytes: null,
  diskTotalBytes: null,
  networks: [],
  startedAt: null,
  alerts: [],
  reportedAt: null,
  threads: null,
  gatewayInterface: null,
};

type Get = (path: string) => Promise<unknown>;

/** Everything that Pulse lists for a question, such as `type=agent`. */
export async function listResources<Schema extends z.ZodType>(
  get: Get,
  question: string,
  schema: Schema,
  pages = mostPages,
): Promise<z.infer<Schema>[]> {
  const readPage = async (page: number) =>
    readAnswer(pageSchema, await get(`/api/resources?${question}&limit=${itemsPerPage}&page=${page}`));
  const first = await readPage(1);
  const found = [...first.data];
  if (first.meta.totalPages > pages) throw new PulseError('Pulse lists more than Fleet can read');
  for (let page = 2; page <= first.meta.totalPages; page += 1) found.push(...(await readPage(page)).data);
  return readAnswer(z.array(schema), found);
}

const upStatuses: readonly string[] = ['online', 'warning'];
const readIsUp = ({ status }: Resource) => (status === 'offline' ? false : upStatuses.includes(status) ? true : null);
const withoutPrefix = (address: string) => address.split('/')[0] ?? address;

/** Every machine with Docker has the same ones on its bridges, so they say nothing about which machine it is. */
const containerInterface = /^(docker|br-|veth)/;

function addressesOf({ identity, agent }: Resource): string[] {
  const ofContainers = new Set(
    (agent?.networkInterfaces ?? [])
      .filter(({ name }) => containerInterface.test(name))
      .flatMap(({ addresses }) => (addresses ?? []).map(withoutPrefix)),
  );
  return (identity?.ipAddresses ?? []).filter(
    (address) => isIP(address) > 0 && describeAddress(address).scope !== null && !ofContainers.has(address),
  );
}

function describeResource(resource: Resource): ExternalItem {
  const { id, name, agent, proxmox, lastSeen } = resource;
  const system = proxmox ? `Proxmox VE ${proxmox.pveVersion ?? ''}` : [agent?.osName, agent?.osVersion].join(' ');
  return {
    externalId: id,
    name: name.toLowerCase(),
    addresses: addressesOf(resource),
    details: {
      System: system.trim() || null,
      'Agent version': agent?.agentVersion ?? null,
      'Last seen': readIsUp(resource) ? 'Online' : (lastSeen ?? null),
    },
  };
}

const isAbout = (alert: Alert, { agent, proxmox }: Resource) => {
  const agentId = agent?.agentId;
  const { resourceId, metadata, node } = alert;
  if (agentId) {
    // Such as `agent:<id>`, `docker:<id>` and `agent:<id>/disk:root`.
    const isNamed = resourceId?.split(/[:/]/).includes(agentId);
    if (isNamed || metadata?.hostId === agentId || metadata?.agentId === agentId) return true;
  }
  return Boolean(proxmox?.nodeName) && node === proxmox?.nodeName;
};

function describeSnapshot(resource: Resource, alerts: Alert[]): PulseSnapshot {
  const { metrics, agent, uptime } = resource;
  const isUp = readIsUp(resource);
  // Pulse goes on giving the last numbers of a machine that is gone.
  const current = isUp ? metrics : null;
  const reportedAt = agent?.lastReportAt ?? resource.lastSeen ?? null;
  const uptimeSeconds = agent?.uptimeSeconds ?? uptime ?? null;
  const cpuPercent = current?.cpu?.percent ?? null;
  return {
    isUp,
    cpuPercent: cpuPercent === null ? null : Math.min(cpuPercent, highestPercent),
    memoryUsedBytes: current?.memory?.used ?? null,
    memoryTotalBytes: metrics?.memory?.total ?? null,
    diskUsedBytes: current?.disk?.used ?? null,
    diskTotalBytes: metrics?.disk?.total ?? null,
    networks: (agent?.networkInterfaces ?? []).map(({ name, addresses, rxBytes, txBytes }) => ({
      name,
      addresses: (addresses ?? []).map(withoutPrefix).filter((text) => isIP(text) > 0),
      receivedBytes: rxBytes,
      sentBytes: txBytes,
    })),
    startedAt:
      reportedAt && uptimeSeconds !== null
        ? new Date(new Date(reportedAt).getTime() - uptimeSeconds * millisecondsPerSecond).toISOString()
        : null,
    alerts: alerts
      .filter((alert) => isAbout(alert, resource))
      .map(({ id, level, message, startTime }) => ({
        id,
        severity: level === 'critical' ? 'critical' : 'warning',
        message,
        since: startTime ?? null,
      })),
    reportedAt,
    threads: agent?.cpuCount ?? null,
    gatewayInterface: agent?.defaultGateways?.[0]?.interface ?? null,
  };
}

const isOnTailnet = (address: string) => describeAddress(address).scope === 'tailnet';

/**
 * Without the old entry of a machine whose agent was installed again: Pulse keeps it as an offline machine with the same
 * address. Two that are both online stay, because then one of them is not what it says.
 */
function leaveOutReplaced(resources: Resource[]): Resource[] {
  const online = new Set(
    resources
      .filter((resource) => readIsUp(resource))
      .flatMap(addressesOf)
      .filter(isOnTailnet),
  );
  return resources.filter((resource) => readIsUp(resource) || !addressesOf(resource).some((one) => online.has(one)));
}

interface Connection {
  address: string;
  readToken: string;
  /** Before each repetition. */
  pauses?: readonly number[];
}

/** The machines of Pulse for one poll: Pulse is asked once, whatever is read from the answer. */
export function createPulseIntegration({
  address,
  readToken,
  pauses = retryPausesMilliseconds,
}: Connection): Integration<PulseSnapshot> {
  let answer: Promise<{ resources: Resource[]; alerts: Alert[] }> | undefined;

  const ask = async (signal: AbortSignal) => {
    const get = (path: string) => askPulse({ address, token: readToken, path, signal });
    const resources = await listResources(get, 'type=agent', resourceSchema);
    const alerts = readAnswer(alertsSchema, await get('/api/alerts/active')) ?? [];
    // An item that moved to the next page while Fleet was reading comes twice.
    const unique = new Map(resources.map((resource) => [resource.id, resource]));
    // Guests of a Proxmox node have a type of their own. Fleet reads them from the node.
    return { resources: leaveOutReplaced([...unique.values()].filter(({ type }) => type === 'agent')), alerts };
  };
  const askAgain = async (signal: AbortSignal) => {
    for (const pause of pauses) {
      try {
        return await ask(signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof PulseError) || error.wasRefused) throw error;
      }
      await wait(pause, undefined, { signal });
    }
    return ask(signal);
  };
  const read = (signal: AbortSignal) => (answer ??= askAgain(signal));

  return {
    key: pulseKey,
    health: async (signal) => {
      try {
        await read(signal);
        return { isWorking: true, version: null };
      } catch (error) {
        if (!(error instanceof PulseError)) throw error;
        return { isWorking: false, problem: error.message };
      }
    },
    listExternal: async (signal) => (await read(signal)).resources.map(describeResource),
    fetchSnapshot: async (externalId, signal) => {
      const { resources, alerts } = await read(signal);
      const resource = resources.find(({ id }) => id === externalId);
      return resource ? describeSnapshot(resource, alerts) : null;
    },
  };
}
