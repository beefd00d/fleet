import { eq } from 'drizzle-orm';
import type { AppCount, LiveState, OwnContainers, ServicesPage, ServiceKeeper, ShownService } from '../../shared';
import type { Reader } from '../database/connection';
import { integrationLink, integrationState, machine, service } from '../database/schema';
import { isChecking } from '../checks/readChecks';
import { formatMoment } from '../formatMoment';
import type { SeenContainer } from '../integrations/pulseContainers';
import { listCheckedMachines } from '../machines/checkedMachines';
import { groupByMachine } from '../machines/groupByMachine';
import { readOldestAcceptable } from '../schedules/schedules';
import { readTrueNasAccess, type KeySettings } from '../trueNas/trueNasAccess';
import { readTrueNasReading } from '../trueNas/trueNasReading';
import { readContainerReadings, type ContainerReading } from './containerReadings';
import {
  dokployKey,
  listHiddenServices,
  notConnectedProblem,
  readDokployReading,
  type DokployReading,
} from './saveDokployServices';

/** Of the containers of one machine that nothing manages. */
const mostContainers = 500;
const dokploysServices: readonly string[] = ['dokploy', 'dokploy-postgres', 'dokploy-redis', 'dokploy-agent'];
/** Made without Swarm and without Compose. */
const dokploysContainers: readonly string[] = ['dokploy-traefik', 'dokploy-monitoring'];
const fleetsProject = 'fleet';

type ServiceRow = typeof service.$inferSelect;
interface MachineRow {
  id: string;
  name: string | null;
  isCentral: boolean;
}

type Live = Pick<ShownService, 'state' | 'seenAt' | 'containers' | 'cpuPercent' | 'memoryBytes' | 'isUsageIncomplete'>;

const addUp = (amounts: (number | null)[]) => {
  const known = amounts.filter((one) => one !== null);
  return known.length === 0 ? null : known.reduce((sum, one) => sum + one, 0);
};

function addUsage(
  containers: SeenContainer[],
  { isLive, isComplete }: Pick<ContainerReading, 'isLive' | 'isComplete'>,
) {
  const running = containers.filter(({ isRunning }) => isRunning);
  const isMissing = ({ cpuPercent, memoryBytes }: SeenContainer) => cpuPercent === null || memoryBytes === null;
  return {
    cpuPercent: isLive ? addUp(running.map(({ cpuPercent }) => cpuPercent)) : null,
    memoryBytes: isLive ? addUp(running.map(({ memoryBytes }) => memoryBytes)) : null,
    isUsageIncomplete: isLive && (!isComplete || running.some(isMissing)),
  };
}

type Judged = Omit<Live, 'seenAt'> & { seenAt: Date | null };

/** The dashboard only counts the states of all services. Writing out the rest, such as a thousand moments, takes longer than finding them. */
interface FoundService {
  name: string;
  live: Judged;
  describe: () => Omit<ShownService, keyof Live>;
}

const showService = ({ live, describe }: FoundService): ShownService => ({
  ...describe(),
  ...live,
  seenAt: live.seenAt && formatMoment(live.seenAt),
});

const nothingKnown: Judged = {
  state: 'unknown',
  seenAt: null,
  containers: null,
  cpuPercent: null,
  memoryBytes: null,
  isUsageIncomplete: false,
};

/** `since` is when the service was last started, as far as Fleet knows. Containers that were looked at before say nothing about it. */
function judge(containers: SeenContainer[], reading: ContainerReading | undefined, since: Date): Judged {
  if (!reading) return nothingKnown;
  const seenAt = reading.isLive ? null : reading.seenAt;
  const isMissing = containers.length === 0 && (!reading.isComplete || since > reading.seenAt);
  if (reading.isOld || isMissing) return { ...nothingKnown, seenAt };
  const replaced = new Set(
    containers.flatMap(({ isRunning, swarmService }) => (isRunning ? (swarmService ?? []) : [])),
  );
  // Swarm keeps the stopped containers of earlier starts.
  const counted = containers.filter(
    ({ isRunning, swarmService }) => isRunning || swarmService === null || !replaced.has(swarmService),
  );
  const running = counted.filter(({ isRunning }) => isRunning).length;
  const total = counted.length;
  const state: LiveState = running === 0 ? 'stopped' : running < total ? 'partly' : 'running';
  return { state, seenAt, containers: { running, total }, ...addUsage(containers, reading) };
}

const swarmKey = (name: string) => `service ${name}`;
const projectKey = (name: string) => `project ${name}`;

/** The containers of a machine by the names that Dokploy gives them. Only exact names count: `shop-2` is not `shop`. */
function groupContainers(containers: SeenContainer[]): Map<string, SeenContainer[]> {
  const groups = new Map<string, SeenContainer[]>();
  const add = (key: string, container: SeenContainer) => {
    const group = groups.get(key);
    if (group) group.push(container);
    else groups.set(key, [container]);
  };
  for (const container of containers) {
    if (container.swarmService) add(swarmKey(container.swarmService), container);
    if (container.project) add(projectKey(container.project), container);
  }
  return groups;
}

const isOwn = ({ name, project, swarmService }: SeenContainer, isCentral: boolean) =>
  swarmService
    ? dokploysServices.includes(swarmService)
    : project
      ? isCentral && project === fleetsProject
      : dokploysContainers.includes(name);

const trueNasStates: Record<string, LiveState> = { RUNNING: 'running', STOPPED: 'stopped', CRASHED: 'stopped' };

const describeRow = (row: ServiceRow, machineName: string | null) => ({
  id: row.id,
  machineId: row.machineId,
  machineName,
  name: row.name,
  type: row.type,
  project: row.project,
  environment: row.environment,
  domains: row.domains,
  deployStatus: row.lastDeployStatus,
  deployedAt: row.lastDeployedAt && formatMoment(row.lastDeployedAt),
  link: row.dokployUrl,
});

interface Found {
  services: FoundService[];
  own: OwnContainers | null;
  /** More containers than a page can list. Only their number is given. */
  notShown: FoundService[];
}

interface Known {
  rows: ServiceRow[];
  reading: ContainerReading | undefined;
  /** Whether a container that Fleet does not find in Dokploy is not from there. */
  knowsDokploy: boolean;
  trueNas: { link: string | null; isCurrent: boolean; readAt: Date } | null;
}

function describeMachine(
  { id: machineId, name: machineName, isCentral }: MachineRow,
  { rows, reading, knowsDokploy, trueNas }: Known,
): Found {
  const groups = groupContainers(reading?.containers ?? []);
  const taken = new Set<SeenContainer>();
  const appNames = new Set(rows.map(({ appName }) => appName));
  // `<stack>_<service>` is how Docker names a service of a stack. Only Pulse says by itself of which stack it is.
  const findStack = ({ type, appName }: ServiceRow) =>
    type === 'compose'
      ? (reading?.containers ?? []).filter(
          ({ swarmService }) => swarmService?.startsWith(`${appName}_`) && !appNames.has(swarmService),
        )
      : [];
  const ofDokploy = rows
    .filter(({ source }) => source === 'dokploy')
    .map((row): FoundService => {
      const key = row.type === 'compose' ? projectKey : swarmKey;
      const containers = row.appName ? (groups.get(key(row.appName)) ?? findStack(row)) : [];
      for (const container of containers) taken.add(container);
      const since = row.lastDeployedAt ?? row.createdAt;
      return {
        name: row.name,
        live: judge(containers, reading, since),
        describe: () => ({ ...describeRow(row, machineName), keeper: 'dokploy' }),
      };
    });
  const ofTrueNas = rows
    .filter(({ source }) => source === 'truenas')
    .map((row): FoundService => {
      const readAt = trueNas?.readAt ?? row.lastSeenAt;
      const live = trueNas?.isCurrent
        ? { ...nothingKnown, state: trueNasStates[row.runningState ?? ''] ?? 'unknown' }
        : { ...nothingKnown, seenAt: readAt };
      return {
        name: row.name,
        live,
        describe: () => ({
          ...describeRow(row, machineName),
          deployStatus: row.runningState?.toLowerCase() ?? null,
          link: trueNas?.link ?? null,
          keeper: 'truenas',
        }),
      };
    });

  const others = (reading?.containers ?? []).filter((container) => !taken.has(container));
  const own = others.filter((container) => isOwn(container, isCentral));
  // The containers of one service of Swarm have a new name after each start.
  const unmanaged = new Map<string, SeenContainer[]>();
  for (const container of others) {
    if (isOwn(container, isCentral)) continue;
    const key = container.swarmService ? swarmKey(container.swarmService) : `container ${container.name}`;
    const group = unmanaged.get(key);
    if (group) group.push(container);
    else unmanaged.set(key, [container]);
  }
  const keeper: ServiceKeeper = knowsDokploy ? 'nobody' : 'unknown';
  const byHand = [...unmanaged].flatMap(([key, containers]): FoundService[] => {
    const [first] = containers;
    if (!first) return [];
    return [
      {
        name: first.swarmService ?? first.name,
        live: judge(containers, reading, new Date(0)),
        describe: () => ({
          id: `${machineId} ${key}`,
          machineId,
          machineName,
          name: first.swarmService ?? first.name,
          type: 'container',
          project: first.project,
          environment: null,
          keeper,
          domains: [],
          deployStatus: null,
          deployedAt: null,
          link: null,
        }),
      },
    ];
  });
  const names = [...new Set(own.map(({ name, swarmService }) => swarmService ?? name))].toSorted();
  return {
    services: [...ofDokploy, ...ofTrueNas, ...byHand.slice(0, mostContainers)],
    own:
      own.length === 0
        ? null
        : { machineId, machineName, names, ...addUsage(own, reading ?? { isLive: false, isComplete: false }) },
    notShown: byHand.slice(mostContainers),
  };
}

interface DokployState {
  reading: DokployReading | null;
  /** When it last answered, and since when that is too long ago. */
  lastSuccessAt: Date | null;
  isCurrent: boolean;
  isOff: boolean;
  hasKey: boolean;
  /** Why the last reading failed. */
  problem: string | null;
  hidden: ReturnType<typeof listHiddenServices>;
}

function readDokployState(database: Reader, now: Date): DokployState {
  const state = database.select().from(integrationState).where(eq(integrationState.integration, dokployKey)).get();
  const longest = state?.enabled === false ? null : readOldestAcceptable(database, 'dokploy_read');
  const lastSuccessAt = state?.lastSuccessAt ?? null;
  return {
    reading: readDokployReading(database),
    lastSuccessAt,
    isCurrent: longest !== null && lastSuccessAt !== null && now.getTime() - lastSuccessAt.getTime() <= longest,
    isOff: longest === null,
    hasKey: state?.problem !== notConnectedProblem,
    problem: state?.problem ?? null,
    hidden: listHiddenServices(database),
  };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What the owner must know to read the list right. */
function describeDokploy({
  reading,
  lastSuccessAt,
  isCurrent,
  isOff,
  hasKey,
  problem,
  hidden,
}: DokployState): string[] {
  if (!reading || !lastSuccessAt) {
    return ['Fleet has not read Dokploy yet, so it cannot tell which containers Dokploy manages'];
  }
  const notes: string[] = [];
  if (!isCurrent || !hasKey) {
    const when = formatMoment(lastSuccessAt);
    notes.push(
      isOff || !hasKey
        ? `Fleet does not read Dokploy now. The Dokploy data here is from ${when}`
        : `Fleet has not been able to read Dokploy since ${when}${problem ? `: ${problem}` : ''}. The data from then is still shown`,
    );
  }
  if (reading.unreadable > 0) {
    notes.push(`Fleet cannot read ${plural(reading.unreadable, 'entry', 'entries')} in Dokploy's list`);
  }
  if (reading.waiting > 0) {
    notes.push(`Fleet does not know yet where ${plural(reading.waiting, 'service runs', 'services run')}`);
  }
  const ofDokployItself = hidden.filter(({ serverId }) => serverId === null).length;
  if (ofDokployItself > 0) {
    const count = plural(ofDokployItself, 'service', 'services');
    notes.push(
      `${count} next to Dokploy itself: not listed until you register the Fleet host on the Register the Fleet host page`,
    );
  }
  const ofOthers = hidden.filter(({ serverId }) => serverId !== null);
  if (ofOthers.length > 0) {
    const names = new Set(
      ofOthers.map(({ serverName }) => serverName ?? 'a server that Dokploy does not show to Fleet'),
    );
    const count = plural(ofOthers.length, 'service is', 'services are');
    notes.push(
      `${count} not listed, because Fleet does not know the machine: ${[...names].join(', ')}. Link it on the Discovered page`,
    );
  }
  return notes;
}

function readMachines(database: Reader, machineId: string | null): MachineRow[] {
  const isShown = machineId ? eq(machine.id, machineId) : eq(machine.lifecycle, 'active');
  return database
    .select({ id: machine.id, name: machine.name, isCentral: machine.isCentral })
    .from(machine)
    .where(isShown)
    .all();
}

/** Each machine with what runs on it. Without `settings` the links to TrueNAS are missing. */
function describeMachines(
  database: Reader,
  { machineId, settings, now }: { machineId: string | null; settings: KeySettings | null; now: Date },
) {
  const dokploy = readDokployState(database, now);
  const machines = readMachines(database, machineId);
  const hidden = new Set(dokploy.hidden.map(({ id }) => id));
  const rows = groupByMachine(
    database
      .select()
      .from(service)
      .where(machineId ? eq(service.machineId, machineId) : undefined)
      .all()
      .filter(({ source, externalId }) => source !== 'dokploy' || !hidden.has(externalId)),
  );
  const readings = readContainerReadings(database, machineId, now);
  const linked = new Set(
    database
      .select({ machineId: integrationLink.machineId })
      .from(integrationLink)
      .where(eq(integrationLink.integration, dokployKey))
      .all()
      .map((link) => link.machineId),
  );
  const { reading } = dokploy;
  const knowsAll =
    dokploy.isCurrent && dokploy.hasKey && reading !== null && reading.unreadable === 0 && reading.waiting === 0;
  const readTrueNas = (id: string): Known['trueNas'] => {
    const found = readTrueNasReading(database, id, now);
    if (!found) return null;
    const saved = settings && readTrueNasAccess(settings, id);
    const link = saved?.state === 'set' ? linkToTrueNas(saved.access) : null;
    return { link, isCurrent: found.isCurrent, readAt: found.readAt };
  };
  const described = machines.map((one) => {
    const own = rows.get(one.id) ?? [];
    // One of the servers that Fleet does not know can be this machine.
    const isKnownServer = one.isCentral || linked.has(one.id) || dokploy.hidden.length === 0;
    return {
      id: one.id,
      name: one.name,
      reading: readings.get(one.id),
      ...describeMachine(one, {
        rows: own,
        reading: readings.get(one.id),
        knowsDokploy: knowsAll && isKnownServer,
        trueNas: own.some(({ source }) => source === 'truenas') ? readTrueNas(one.id) : null,
      }),
    };
  });
  return { dokploy, described };
}

const linkToTrueNas = ({ address, port }: { address: string; port: number }) =>
  `https://${address.includes(':') ? `[${address}]` : address}:${port}/ui/apps`;

/** Everything that runs on the machines in use, or on one. Only from the database. */
export function listServices(
  database: Reader,
  settings: KeySettings,
  machineId: string | null = null,
  now = new Date(),
): ServicesPage {
  const { dokploy, described } = describeMachines(database, { machineId, settings, now });
  const reading = machineId === null ? undefined : described[0]?.reading;
  const isChecked = machineId !== null && listCheckedMachines(database).some(({ id }) => id === machineId);
  return {
    services: described.flatMap(({ services }) => services.map(showService).toSorted(compareNames)),
    own: described.flatMap(({ own }) => own ?? []),
    notes: [
      ...describeDokploy(dokploy),
      ...described.flatMap(({ name, notShown, reading: seen }) => [
        ...(notShown.length > 0
          ? [`${plural(notShown.length, 'more container', 'more containers')} on ${name ?? 'a machine'}`]
          : []),
        ...(seen && !seen.isComplete
          ? [`Fleet could not see all containers of ${name ?? 'a machine'}, so some of them can be missing here`]
          : []),
      ]),
    ],
    canLook: isChecked && !reading?.isLive,
    isChecking: isChecked && isChecking(database, machineId),
  };
}

const compareNames = (first: { name: string }, second: { name: string }) => first.name.localeCompare(second.name);

/** By name, as the page Services lists them. */
const findFirst = (services: FoundService[]) =>
  services.reduce<FoundService | null>(
    (first, one) => (first === null || compareNames(one, first) < 0 ? one : first),
    null,
  );

/** For the dashboard: how many run on each machine. */
export function countApps(database: Reader, now = new Date()): Map<string, AppCount> {
  const { described } = describeMachines(database, { machineId: null, settings: null, now });
  return new Map(
    described.flatMap(({ id, services: shown, reading, notShown }) => {
      const services = [...shown, ...notShown].map(({ live }) => live);
      const seenAt = findFirst(shown.filter(({ live }) => live.seenAt !== null))?.live.seenAt ?? null;
      const unknown = services.filter(({ state }) => state === 'unknown');
      const running = services.filter(({ state }) => state === 'running' || state === 'partly').length;
      // Nothing is known about the machine, which is not the same as nothing running there.
      if (services.length === 0 && !reading) return [];
      return [
        [
          id,
          {
            total: services.length,
            running: services.length > 0 && unknown.length === services.length ? null : running,
            unknown: unknown.length,
            seenAt: seenAt && formatMoment(seenAt),
          },
        ] as const,
      ];
    }),
  );
}
