import { z } from 'zod';
import { cleanText, plainText } from '../../server/trueNas/plainText';
import { comparePools, trueNasDataSchema, type TrueNasData, type TrueNasDisk, type TrueNasPool } from '../../shared';
import { SlowAnswerError, TrueNasError, type TrueNasClient } from './trueNasClient';

const longestText = 200;
const longestAlert = 500;
/** More than any system of one owner has. */
const mostEntries = 500;
const highestPercent = 100;
const highestPort = 65_535;
/** The last one that ISO 8601 writes with four digits. */
const latestMoment = Date.UTC(9999, 11, 31);
/** The live figures, sent every 2 seconds. */
const liveFigures = 'reporting.realtime';

/** One strange value must not hide all others, so it counts as unknown. */
const orNull = <Schema extends z.ZodType>(schema: Schema) =>
  schema
    .nullish()
    .transform((value) => value ?? null)
    .catch(null);
const amount = orNull(z.number().nonnegative());
const text = z.string().transform((value) => cleanText(value, longestText));
/** TrueNAS writes a moment as `{"$date": <milliseconds>}`. */
const moment = orNull(
  z
    .object({ $date: z.number().nonnegative().max(latestMoment) })
    .transform(({ $date }) => new Date($date))
    .transform((date) => date.toISOString()),
);
const listOf = <Schema extends z.ZodType>(schema: Schema) =>
  z.array(schema).transform((entries) => entries.slice(0, mostEntries));

const systemSchema = z.object({
  version: text,
  physmem: amount,
  model: orNull(text),
  cores: amount,
  boottime: moment,
});

const deviceSchema = z.object({
  type: z.string(),
  status: text,
  disk: orNull(text),
  unavail_disk: orNull(z.object({ name: orNull(text), serial: orNull(text) })),
  stats: orNull(z.object({ read_errors: amount, write_errors: amount, checksum_errors: amount })),
  get children() {
    return orNull(z.array(deviceSchema));
  },
});
type Device = z.infer<typeof deviceSchema>;

const poolSchema = z.object({
  name: text,
  status: text,
  healthy: z.boolean(),
  status_detail: orNull(plainText(longestAlert)),
  size: amount,
  allocated: amount,
  scan: orNull(z.object({ function: orNull(text), state: orNull(text), percentage: amount })),
  topology: orNull(z.record(z.string(), z.array(deviceSchema).catch([]))),
});
type Pool = z.infer<typeof poolSchema>;

const diskSchema = z.object({
  name: text,
  serial: orNull(text),
  model: orNull(text),
  size: amount,
  pool: orNull(text),
});
const alertSchema = z.object({
  uuid: text,
  klass: text,
  level: text,
  formatted: orNull(plainText(longestAlert)),
  dismissed: z.boolean(),
  datetime: moment,
});
const replicationSchema = z.object({
  id: z.number(),
  name: text,
  enabled: z.boolean(),
  state: orNull(z.object({ state: orNull(text), error: orNull(plainText(longestAlert)), datetime: moment })),
});
const serviceSchema = z.object({ service: text, enable: z.boolean(), state: text });
const appSchema = z.object({
  name: text,
  state: text,
  upgrade_available: z.boolean().catch(false),
  active_workloads: orNull(
    z.object({
      used_ports: z.array(
        z.object({
          protocol: z.string(),
          host_ports: z.array(z.object({ host_port: z.int().min(1).max(highestPort) })),
        }),
      ),
    }),
  ),
});
type App = z.infer<typeof appSchema>;
const virtualMachineSchema = z.object({ name: text, status: z.object({ state: text }) });
const updateSchema = z.object({
  /** Null when TrueNAS could not look, or waits for a restart. */
  status: orNull(z.object({ new_version: orNull(z.object({ version: text })) })),
  error: orNull(z.object({ reason: orNull(plainText(longestAlert)) })),
});
const liveSchema = z.object({
  cpu: orNull(z.object({ cpu: z.object({ usage: z.number().min(0).max(highestPercent) }) })),
  memory: orNull(z.object({ arc_size: amount, physical_memory_total: amount, physical_memory_available: amount })),
});
const loginSchema = z.object({ privilege: z.object({ roles: z.object({ $set: z.array(z.string()) }) }) });

const listDisksOf = (devices: Device[]): Device[] =>
  devices.flatMap((device) => (device.children?.length ? listDisksOf(device.children) : [device]));

const countErrors = ({ stats }: Device) =>
  stats && (stats.read_errors ?? 0) + (stats.write_errors ?? 0) + (stats.checksum_errors ?? 0);

function describePool(pool: Pool, isBoot: boolean): TrueNasPool {
  const { name, status, healthy, status_detail: detail, size, allocated, scan } = pool;
  const isRunning = scan?.state === 'SCANNING';
  return {
    name,
    status,
    isHealthy: healthy,
    isBoot,
    usedBytes: allocated,
    sizeBytes: size,
    detail,
    running: isRunning
      ? {
          name: scan.function === 'RESILVER' ? 'Repair' : 'Scrub',
          percent: scan.percentage && Math.floor(scan.percentage),
        }
      : null,
  };
}

/** The disks that TrueNAS has, and those that a pool misses. */
function describeDisks(
  disks: z.infer<typeof diskSchema>[],
  pools: Pool[],
  temperatures: Record<string, number | null>,
): TrueNasDisk[] {
  const members = pools.flatMap((pool) =>
    listDisksOf(Object.values(pool.topology ?? {}).flat())
      .slice(0, mostEntries)
      .map((device) => ({ pool: pool.name, device })),
  );
  const found = disks.map(({ name, serial, model, size, pool }): TrueNasDisk => {
    const member = members.find(({ device }) => device.disk === name);
    return {
      name,
      serial,
      model,
      sizeBytes: size,
      pool: member?.pool ?? pool,
      temperature: (Object.hasOwn(temperatures, name) ? temperatures[name] : null) ?? null,
      status: member?.device.status ?? null,
      errorCount: member ? countErrors(member.device) : null,
    };
  });
  const missing = members
    .filter(({ device }) => !disks.some(({ name }) => name === device.disk))
    .map(({ pool, device }): TrueNasDisk => {
      const { disk, unavail_disk: gone, status } = device;
      return {
        name: disk ?? gone?.name ?? 'without a name',
        serial: gone?.serial ?? null,
        model: null,
        sizeBytes: null,
        pool,
        temperature: null,
        status,
        errorCount: countErrors(device),
      };
    });
  return [...found, ...missing.slice(0, mostEntries)];
}

function describeUpdateProblem({ status, error }: z.infer<typeof updateSchema>): string | null {
  if (error) return error.reason ?? 'TrueNAS could not check for updates';
  return status ? null : 'TrueNAS does not report whether there is a newer version. It may be waiting for a restart';
}

const describeApp = ({ name, state, upgrade_available: hasUpdate, active_workloads: workloads }: App) => {
  const used = (workloads?.used_ports ?? []).filter(({ protocol }) => protocol !== 'udp');
  const ports = used.flatMap(({ host_ports: open }) => open.map(({ host_port: port }) => port));
  return { name, state, hasUpdate, ports: [...new Set(ports)] };
};

const lookingRole = /(^READONLY_ADMIN|_READ)$/;

/** Asks only what a key of a user with the role Readonly Admin may ask. One part that fails leaves the others. */
export async function readTrueNasData(client: TrueNasClient): Promise<TrueNasData> {
  const notRead: string[] = [];
  const parse = <Schema extends z.ZodType>(name: string, schema: Schema, answer: unknown): z.infer<Schema> => {
    const { success, data, error } = schema.safeParse(answer);
    if (success) return data;
    const field = error.issues[0]?.path.join('.');
    throw new TrueNasError(
      'answer',
      `${name}: a response that Fleet does not recognize${field ? `, at ${field}` : ''}`,
    );
  };
  const ask = async <Schema extends z.ZodType>(method: string, schema: Schema, parameters?: unknown[]) =>
    parse(method, schema, await client.call(method, parameters));
  const orNothing = async <Value>(reading: Promise<Value>): Promise<Value | null> => {
    try {
      return await reading;
    } catch (error) {
      // When TrueNAS is gone, what came before is no whole answer.
      const isOnlyThisPart =
        error instanceof SlowAnswerError || (error instanceof TrueNasError && error.kind === 'answer');
      if (!isOnlyThisPart) throw error;
      notRead.push(error.message);
      return null;
    }
  };

  const system = await ask('system.info', systemSchema);
  // One after the other: TrueNAS allows only a few calls at a time.
  const login = await orNothing(ask('auth.me', loginSchema));
  const pools = await orNothing(ask('pool.query', listOf(poolSchema)));
  const bootPool = await orNothing(ask('boot.get_state', poolSchema));
  const disks = await orNothing(ask('disk.query', listOf(diskSchema), [[], { extra: { pools: true } }]));
  const temperatures = await orNothing(ask('disk.temperatures', z.record(z.string(), orNull(z.number()))));
  const alerts = await orNothing(ask('alert.list', listOf(alertSchema)));
  const replications = await orNothing(ask('replication.query', listOf(replicationSchema)));
  const services = await orNothing(ask('service.query', listOf(serviceSchema)));
  const apps = await orNothing(ask('app.query', listOf(appSchema)));
  const virtualMachines = await orNothing(ask('vm.query', listOf(virtualMachineSchema)));
  const update = await orNothing(ask('update.status', updateSchema));
  const live = await orNothing(client.readEvent(liveFigures).then((answer) => parse(liveFigures, liveSchema, answer)));

  const { physical_memory_total: total = null, physical_memory_available: available = null } = live?.memory ?? {};
  const cacheBytes = live?.memory?.arc_size ?? null;
  const allPools = pools && [...pools, ...(bootPool ? [bootPool] : [])];
  const data: TrueNasData = {
    version: system.version,
    cpuModel: system.model,
    threads: system.cores,
    startedAt: system.boottime,
    cpuPercent: live?.cpu?.cpu.usage ?? null,
    memoryTotalBytes: total ?? system.physmem,
    memoryUsedBytes: total === null || available === null ? null : Math.max(0, total - available - (cacheBytes ?? 0)),
    cacheBytes,
    pools: allPools && allPools.map((pool) => describePool(pool, pool === bootPool)).toSorted(comparePools),
    disks: disks && allPools && describeDisks(disks, allPools, temperatures ?? {}),
    alerts:
      alerts &&
      alerts
        .filter(({ dismissed }) => !dismissed)
        .map(({ uuid, klass, level, formatted, datetime }) => ({
          id: uuid,
          kind: klass,
          level,
          text: formatted ?? klass,
          since: datetime,
        })),
    replications:
      replications &&
      replications.map(({ id, name, enabled, state }) => ({
        id: String(id),
        name,
        isEnabled: enabled,
        state: state?.state ?? null,
        problem: state?.error ?? null,
        endedAt: state?.datetime ?? null,
      })),
    stoppedServices:
      services && services.filter(({ enable, state }) => enable && state !== 'RUNNING').map(({ service }) => service),
    apps: apps && apps.map(describeApp),
    virtualMachines: virtualMachines && virtualMachines.map(({ name, status }) => ({ name, state: status.state })),
    update: update && {
      newVersion: update.status?.new_version?.version ?? null,
      problem: describeUpdateProblem(update),
    },
    canChange: login && login.privilege.roles.$set.some((role) => !lookingRole.test(role)),
    notRead,
  };
  // What the pages could not read again would hide everything without a word.
  return parse('TrueNAS', trueNasDataSchema, data);
}
