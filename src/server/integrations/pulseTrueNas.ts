import { z } from 'zod';
import {
  comparePools,
  onlinePool,
  trueNasDataSchema,
  type PulseAccess,
  type PulseTrueNas,
  type TrueNasData,
  type TrueNasDisk,
  type TrueNasPool,
} from '../../shared';
import { writeLog } from '../log';
import { plainText } from '../trueNas/plainText';
import {
  amount,
  askPulse,
  listResources,
  moment,
  orNull,
  PulseError,
  readAnswer,
  shownText,
  uptimeAmount,
} from './pulse';

// A TrueNAS system that Pulse reads through its own API. `docs/integrations.md` lists which field of Pulse gives what.

const partNames = { pools: 'Pools', parts: 'Disks, apps and virtual machines', runs: 'Replications' } as const;
const longestAlert = 500;
/** More than any system of one owner has. */
const mostEntries = 500;
const highestPercent = 100;
const highestPort = 65_535;
const millisecondsPerSecond = 1000;
const mostReplicationRuns = 500;
const replicationsPath = `/api/recovery/points?provider=truenas&kind=backup&mode=remote&limit=${mostReplicationRuns}`;

const alertText = plainText(longestAlert);

const systemSchema = z.object({
  id: z.string().min(1),
  lastSeen: moment,
  metrics: orNull(z.object({ cpu: orNull(z.object({ percent: amount, value: amount })) })),
  // Not `orNull`: alerts in an unknown form must not look like none.
  incidents: z
    .array(
      z.object({
        nativeId: orNull(shownText),
        /** Pulse adds findings of its own, without it. */
        nativeSeverity: orNull(shownText),
        code: orNull(z.string()),
        source: orNull(shownText),
        summary: orNull(alertText),
        startedAt: moment,
      }),
    )
    .nullish(),
  agent: z.object({
    /** The connection in Pulse. The runs of replications name it. */
    agentId: z.string(),
    cpuCount: orNull(z.number().int().positive()),
    uptimeSeconds: uptimeAmount,
    memory: orNull(z.object({ total: amount, used: amount, cache: amount })),
  }),
  truenas: z.object({
    version: shownText,
    services: orNull(z.array(z.object({ service: shownText, enabled: z.boolean(), state: shownText }))),
  }),
});
type System = z.infer<typeof systemSchema>;

const poolSchema = z.object({
  id: z.string(),
  name: shownText,
  tags: orNull(z.array(z.string())),
  metrics: orNull(z.object({ disk: orNull(z.object({ used: amount, total: amount })) })),
  storage: z.object({
    zfsPoolState: shownText,
    poolHealth: orNull(z.object({ severity: z.string() })),
    zfsPool: orNull(
      z.object({
        status: orNull(alertText),
        scanDetails: orNull(z.object({ function: orNull(shownText), state: orNull(shownText), percentage: amount })),
        devices: orNull(
          z.array(
            z.object({
              name: shownText,
              type: z.string(),
              disk: orNull(shownText),
              state: shownText,
              readErrors: amount,
              writeErrors: amount,
              checksumErrors: amount,
            }),
          ),
        ),
      }),
    ),
  }),
});
type Pool = z.infer<typeof poolSchema>;
type Device = NonNullable<NonNullable<Pool['storage']['zfsPool']>['devices']>[number];

const partSchema = z.object({
  type: z.string(),
  name: shownText,
  physicalDisk: orNull(
    z.object({
      model: orNull(shownText),
      serial: orNull(shownText),
      sizeBytes: amount,
      health: orNull(z.string()),
      temperature: orNull(z.number()),
      storageState: orNull(shownText),
    }),
  ),
  truenas: orNull(
    z.object({
      app: orNull(
        z.object({
          name: shownText,
          state: shownText,
          upgradeAvailable: orNull(z.boolean()),
          usedPorts: orNull(
            z.array(
              z.object({
                protocol: orNull(z.string()),
                hostPorts: orNull(z.array(z.object({ hostPort: z.int().min(1).max(highestPort) }))),
              }),
            ),
          ),
        }),
      ),
      vm: orNull(z.object({ name: shownText, state: shownText })),
    }),
  ),
});
type Part = z.infer<typeof partSchema>;

const runSchema = z.object({
  startedAt: moment,
  completedAt: moment,
  details: z.object({
    taskId: shownText,
    taskName: orNull(shownText),
    lastState: orNull(shownText),
    lastError: orNull(alertText),
  }),
});
type Run = z.infer<typeof runSchema>;

/** Pulse writes it where TrueNAS says that nothing is wrong. */
const calmStatus = 'OK';
const calmSeverities: readonly string[] = ['healthy', 'monitor'];
const failedState = 'ERROR';
/** The tag that Pulse gives the pool of TrueNAS itself. */
const bootTag = 'boot-pool';
const replicationCode = 'truenas_replication';
/** TrueNAS also has an alert for a run that worked. */
const successLevel = 'INFO';
const smartCode = 'truenas_smart';

const countErrors = ({ readErrors, writeErrors, checksumErrors }: Device) =>
  (readErrors ?? 0) + (writeErrors ?? 0) + (checksumErrors ?? 0);

function describePool({ name, tags, metrics, storage }: Pool): TrueNasPool {
  const { zfsPoolState: status, poolHealth, zfsPool } = storage;
  const scan = zfsPool?.scanDetails;
  const detail = zfsPool?.status;
  return {
    name,
    status,
    isHealthy: poolHealth ? calmSeverities.includes(poolHealth.severity) : status === onlinePool,
    isBoot: tags?.includes(bootTag) ?? false,
    usedBytes: metrics?.disk?.used ?? null,
    sizeBytes: metrics?.disk?.total ?? null,
    detail: detail && detail !== calmStatus ? detail : null,
    running:
      scan?.state === 'SCANNING'
        ? {
            name: scan.function === 'RESILVER' ? 'Repair' : 'Scrub',
            percent: scan.percentage === null ? null : Math.min(Math.floor(scan.percentage), highestPercent),
          }
        : null,
  };
}

/** The disks that TrueNAS has, and those that a pool misses, which Pulse lists only in the pool. */
function describeDisks(parts: Part[], pools: Pool[]): TrueNasDisk[] {
  const members = pools.flatMap(({ name: pool, storage }) =>
    (storage.zfsPool?.devices ?? []).filter(({ type }) => type === 'disk').map((device) => ({ pool, device })),
  );
  const found = parts.flatMap(({ name, physicalDisk: disk }): TrueNasDisk[] => {
    if (!disk) return [];
    const member = members.find(({ device }) => device.disk === name);
    const status = member?.device.state ?? disk.storageState;
    return [
      {
        name,
        serial: disk.serial,
        model: disk.model,
        // Zero for one that was taken out.
        sizeBytes: disk.sizeBytes || null,
        pool: member?.pool ?? null,
        // Pulse writes 0 when TrueNAS does not know it.
        temperature: disk.temperature || null,
        // The disk itself can say that it fails while its pool still works.
        status: disk.health === 'FAILED' && (status === null || status === onlinePool) ? 'FAILED' : status || null,
        errorCount: member ? countErrors(member.device) : null,
      },
    ];
  });
  const missing = members
    .filter(({ device }) => !found.some(({ name }) => name === device.disk))
    .map(({ pool, device }): TrueNasDisk => ({
      name: device.disk ?? device.name,
      serial: null,
      model: null,
      sizeBytes: null,
      pool,
      temperature: null,
      status: device.state,
      errorCount: countErrors(device),
    }));
  return [...found, ...missing];
}

const listPortsOf = ({ usedPorts }: NonNullable<NonNullable<Part['truenas']>['app']>) => [
  ...new Set(
    (usedPorts ?? [])
      .filter(({ protocol }) => protocol !== 'udp')
      .flatMap(({ hostPorts }) => (hostPorts ?? []).map(({ hostPort }) => hostPort)),
  ),
];

function describeAlerts({ incidents }: System): NonNullable<TrueNasData['alerts']> {
  return (incidents ?? []).flatMap(({ nativeId, nativeSeverity, code, source, summary, startedAt }) =>
    nativeId && nativeSeverity
      ? [
          {
            id: nativeId,
            kind: code === smartCode ? 'SMART' : (source ?? 'Unknown'),
            level: nativeSeverity,
            text: summary ?? source ?? 'An alert without a text',
            since: startedAt,
          },
        ]
      : [],
  );
}

/**
 * The last run of each replication. Pulse keeps the runs of a deleted replication for 90 days, while TrueNAS itself ends its alert about a
 * failed one. So a failure without that alert is left out.
 */
function describeReplications(runs: Run[], { incidents }: System): NonNullable<TrueNasData['replications']> {
  const momentOf = ({ completedAt, startedAt }: Run) => completedAt ?? startedAt ?? '';
  const last = new Map<string, Run>();
  for (const run of runs) {
    const { taskId } = run.details;
    const known = last.get(taskId);
    if (!known || momentOf(run) > momentOf(known)) last.set(taskId, run);
  }
  const alerts = (incidents ?? []).filter(
    ({ code, nativeSeverity }) => code === replicationCode && nativeSeverity !== successLevel,
  );
  return [...last.values()].flatMap((run) => {
    const { taskId, taskName, lastState, lastError } = run.details;
    const name = taskName ?? taskId;
    if (lastState === failedState && !alerts.some(({ summary }) => summary?.includes(`"${name}"`))) return [];
    return [
      { id: taskId, name, isEnabled: true, state: lastState, problem: lastError || null, endedAt: run.completedAt },
    ];
  });
}

/** One entry of a list, and whose it is. One in an unknown form must not take the answers about other systems with it. */
interface Entry<Value> {
  ownerId: string | null;
  value: Value | null;
}
const entrySchema = <Value>(schema: z.ZodType<Value>, readOwner: (raw: unknown) => string | null | undefined) =>
  z
    .unknown()
    .transform((raw): Entry<Value> => ({ ownerId: readOwner(raw) ?? null, value: schema.safeParse(raw).data ?? null }));
const readParent = (raw: unknown) => z.object({ parentId: z.string() }).safeParse(raw).data?.parentId;
const readConnection = (raw: unknown) =>
  z.object({ details: z.object({ connectionId: z.string() }) }).safeParse(raw).data?.details.connectionId;

/** Null when one of them is in an unknown form, because without it the list would look complete. */
function listOwn<Value>(entries: Entry<Value>[] | null, ownerIds: string[]): Value[] | null {
  const own = entries?.filter(({ ownerId, value }) => (ownerId === null ? value === null : ownerIds.includes(ownerId)));
  const values = own?.flatMap(({ value }) => (value === null ? [] : [value]));
  return values && values.length === own?.length ? values : null;
}

interface Answers {
  pools: Entry<Pool>[] | null;
  parts: Entry<Part>[] | null;
  runs: Entry<Run>[] | null;
  notRead: string[];
}

function describeSystem(system: System, { pools, parts, runs, notRead }: Answers): PulseTrueNas | null {
  const { id, lastSeen, metrics, agent, truenas } = system;
  if (!lastSeen) return null;
  const own = listOwn(pools, [id])?.slice(0, mostEntries) ?? null;
  const parents = [id, ...(own ?? []).map((pool) => pool.id)];
  const ownParts = listOwn(parts, parents)?.slice(0, mostEntries) ?? null;
  const ownRuns = listOwn(runs, [agent.agentId]);
  const unknownForms = [
    ...(pools && !own ? [partNames.pools] : []),
    ...(parts && !ownParts ? [partNames.parts] : []),
    ...(runs && !ownRuns ? [partNames.runs] : []),
  ].map((part) => `${part}: Pulse sent a response in a format that Fleet does not recognize`);
  const cpu = metrics?.cpu?.percent ?? metrics?.cpu?.value ?? null;
  const data: TrueNasData = {
    version: truenas.version,
    cpuModel: null,
    threads: agent.cpuCount ?? null,
    startedAt:
      agent.uptimeSeconds === null
        ? null
        : new Date(Date.parse(lastSeen) - agent.uptimeSeconds * millisecondsPerSecond).toISOString(),
    cpuPercent: cpu === null ? null : Math.min(cpu, highestPercent),
    memoryTotalBytes: agent.memory?.total ?? null,
    memoryUsedBytes: agent.memory?.used ?? null,
    cacheBytes: agent.memory?.cache ?? null,
    pools: own && own.map(describePool).toSorted(comparePools),
    disks: own && ownParts && describeDisks(ownParts, own).slice(0, mostEntries),
    alerts: describeAlerts(system).slice(0, mostEntries),
    replications: ownRuns && describeReplications(ownRuns, system).slice(0, mostEntries),
    stoppedServices:
      truenas.services &&
      truenas.services.filter(({ enabled, state }) => enabled && state !== 'RUNNING').map(({ service }) => service),
    apps:
      ownParts &&
      ownParts.flatMap(({ truenas: about }) =>
        about?.app
          ? [
              {
                name: about.app.name,
                state: about.app.state,
                hasUpdate: about.app.upgradeAvailable ?? false,
                ports: listPortsOf(about.app),
              },
            ]
          : [],
      ),
    virtualMachines: ownParts && ownParts.flatMap(({ truenas: about }) => (about?.vm ? [about.vm] : [])),
    update: null,
    canChange: null,
    notRead: [...notRead, ...unknownForms],
  };
  return { readAt: lastSeen, data: trueNasDataSchema.parse(data) };
}

/** What Pulse says about each TrueNAS system, by the ID of its item. One part that fails leaves the others. */
export async function readTrueNasOfPulse(
  { address, readToken }: Pick<PulseAccess, 'address' | 'readToken'>,
  signal: AbortSignal,
): Promise<Map<string, PulseTrueNas>> {
  const get = (path: string) => askPulse({ address, token: readToken, path, signal });
  const listed = await listResources(
    get,
    'source=truenas&type=agent',
    entrySchema(systemSchema, () => null),
  );
  const systems = listed.flatMap(({ value }) => (value ? [value] : []));
  if (systems.length < listed.length) {
    writeLog('error', 'Pulse described a TrueNAS system in a format that Fleet does not recognize', {
      count: listed.length - systems.length,
    });
  }
  if (systems.length === 0) return new Map();
  const notRead: string[] = [];
  const orNothing = async <Value>(part: string, reading: Promise<Value>): Promise<Value | null> => {
    try {
      return await reading;
    } catch (error) {
      if (!(error instanceof PulseError)) throw error;
      notRead.push(`${part}: ${error.message}`);
      return null;
    }
  };
  const [pools, parts, runs] = await Promise.all([
    orNothing(
      partNames.pools,
      listResources(get, 'source=truenas&type=storage&tags=pool', entrySchema(poolSchema, readParent)),
    ),
    orNothing(
      partNames.parts,
      listResources(get, 'source=truenas&type=physical_disk,app-container,vm', entrySchema(partSchema, readParent)),
    ),
    orNothing(
      partNames.runs,
      get(replicationsPath).then(
        (answer) => readAnswer(z.object({ data: z.array(entrySchema(runSchema, readConnection)) }), answer).data,
      ),
    ),
  ]);
  return new Map(
    systems.flatMap((system) => {
      const found = describeSystem(system, { pools, parts, runs, notRead });
      return found ? [[system.id, found] as const] : [];
    }),
  );
}
