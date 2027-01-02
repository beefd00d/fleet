import { and, eq, gt, inArray, lte, ne } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import {
  checkAreas,
  checkDefinitions,
  describeListsToReview,
  isCheckKey,
  monitoringServices,
  networkSnapshotSchema,
  oldestAcceptable,
  readPulseTrueNas,
  taskDefinitions,
  trueNasSnapshotSchema,
  type HealthLimits,
  type MonitoringService,
  type TrueNasData,
} from '../../shared';
import { countListsToReview } from '../checks/readChecks';
import type { Reader } from '../database/connection';
import { checkResult, machine, snapshot, trafficPeriod, updateState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readErrorCounts } from '../logs/errorCounts';
import { readSftpSnapshot } from '../sftp/sftpSnapshot';
import { readOldestAcceptable } from '../schedules/schedules';
import { chooseTrueNasReading } from '../trueNas/trueNasReading';
import { areListsOld } from '../updatesOfMachines/updateUrgency';
import { pollOf, readPollState } from '../integrations/integrationHealth';
import { tailscaleSnapshotSchema } from '../integrations/tailscaleDevices';
import { groupByMachine } from './groupByMachine';
import { describeStatus, type SourceState } from './health';
import { readHealthLimits } from './healthLimits';
import { countTraffic, toTerabytes } from './traffic';
import { listWarnings } from './warnings';

const millisecondsPerDay = 86_400_000;
const hundredPercent = 100;
const services = Object.keys(monitoringServices) as MonitoringService[];

/** Readings that are this far apart are about the same moment, as long as the owner has not made a schedule slower. */
const comparableMilliseconds = Math.max(
  ...services.map((service) => oldestAcceptable(taskDefinitions[pollOf(service)].first.intervalSeconds ?? 0)),
);

const amount = z.number().nonnegative().nullable();
/** The parts of `UsageSnapshot` that the status and the dashboard need. */
const usageSchema = z.object({
  isUp: z.boolean().nullable(),
  cpuPercent: amount,
  memoryUsedBytes: amount,
  memoryTotalBytes: amount,
  diskUsedBytes: amount,
  diskTotalBytes: amount,
});

/** Rounded down, so that nothing says 85% before it is. */
const percentOf = (used: number | null, total: number | null) =>
  used === null || !total ? null : Math.floor((used * hundredPercent) / total);

const sumOf = (amounts: (number | null)[]) =>
  amounts.length === 0 || amounts.includes(null) ? null : amounts.reduce<number>((sum, one) => sum + (one ?? 0), 0);

/** The disk is that of the pools, because the small one that TrueNAS itself is on says nothing about the data. */
function describeTrueNasUsage({ pools, ...data }: TrueNasData): z.infer<typeof usageSchema> {
  const dataPools = (pools ?? []).filter(({ isBoot }) => !isBoot);
  return {
    isUp: true,
    cpuPercent: data.cpuPercent,
    memoryUsedBytes: data.memoryUsedBytes,
    memoryTotalBytes: data.memoryTotalBytes,
    diskUsedBytes: sumOf(dataPools.map(({ usedBytes }) => usedBytes)),
    diskTotalBytes: sumOf(dataPools.map(({ sizeBytes }) => sizeBytes)),
  };
}

/** Each by itself, because one full pool stops what is on it, whatever room the others have. */
const describeFullPools = ({ pools }: TrueNasData, { diskPercent }: HealthLimits): string[] =>
  (pools ?? []).flatMap(({ name, isBoot, usedBytes, sizeBytes }) => {
    const percent = percentOf(usedBytes, sizeBytes);
    return !isBoot && percent !== null && percent >= diskPercent ? [`Pool ${name} ${percent}% full`] : [];
  });

function describeKeyExpiry(keyExpiresAt: string | null, { keyExpiryDays }: HealthLimits, now: Date): string | null {
  if (keyExpiresAt === null) return null;
  const milliseconds = new Date(keyExpiresAt).getTime() - now.getTime();
  if (milliseconds <= 0) return 'Its Tailscale key has expired';
  const days = Math.floor(milliseconds / millisecondsPerDay);
  if (milliseconds > keyExpiryDays * millisecondsPerDay) return null;
  return `Its Tailscale key expires ${days === 0 ? 'within a day' : `in ${days} ${days === 1 ? 'day' : 'days'}`}`;
}

type CheckRow = typeof checkResult.$inferSelect;

/** What the scheduled checks found, in as few words as the table has room for. The page of the machine has each finding. */
function describeFindings(rows: CheckRow[], now: Date) {
  const open = rows
    .map(({ checkKey, status, severity, lastKnownStatus, lastKnownSeverity }) => ({
      checkKey,
      // A login that fails hides no finding.
      isOpen: (status === 'unknown' ? lastKnownStatus : status) === 'changed',
      isCritical: (status === 'unknown' ? (lastKnownSeverity ?? severity) : severity) === 'critical',
    }))
    .filter(({ isOpen }) => isOpen);
  const describe = (start: string, found: typeof open) => {
    const areas = found.map(({ checkKey }) =>
      isCheckKey(checkKey) ? checkAreas[checkDefinitions[checkKey].area] : checkKey,
    );
    return found.length === 0 ? [] : [`${start}: ${[...new Set(areas)].join(', ')}`];
  };
  const unreadSince = rows
    .flatMap(({ status, unknownSince }) => (status === 'unknown' && unknownSince ? [unknownSince.getTime()] : []))
    .filter((since) => now.getTime() - since > millisecondsPerDay);
  return {
    criticals: describe(
      'Critical finding',
      open.filter(({ isCritical }) => isCritical),
    ),
    warnings: [
      ...describe(
        'Finding',
        open.filter(({ isCritical }) => !isCritical),
      ),
      ...(unreadSince.length > 0
        ? [`Checks cannot be read since ${formatMoment(new Date(Math.min(...unreadSince)))}`]
        : []),
    ],
  };
}

/** Everything that the monitoring knows about the machines, or about one. Only from the database, whatever is running. */
export function readMonitoring(
  database: Reader,
  { machineId, now = new Date() }: { machineId?: string; now?: Date } = {},
) {
  const of = (column: AnySQLiteColumn) => (machineId === undefined ? undefined : eq(column, machineId));
  const machines = database
    .select({
      id: machine.id,
      kind: machine.kind,
      lifecycle: machine.lifecycle,
      alwaysOn: machine.alwaysOn,
      trafficAllowanceTb: machine.trafficAllowanceTb,
      trafficCounting: machine.trafficCounting,
    })
    .from(machine)
    .where(of(machine.id))
    .all();
  const snapshots = groupByMachine(
    database
      .select()
      .from(snapshot)
      .where(and(inArray(snapshot.integration, services), of(snapshot.machineId)))
      .all(),
  );
  const findings = groupByMachine(
    database
      .select()
      .from(checkResult)
      .where(and(ne(checkResult.status, 'ok'), of(checkResult.machineId)))
      .all(),
  );
  const periods = groupByMachine(
    database
      .select()
      .from(trafficPeriod)
      .where(and(lte(trafficPeriod.periodStart, now), gt(trafficPeriod.periodEnd, now), of(trafficPeriod.machineId)))
      .all(),
  );
  const updates = groupByMachine(
    database
      .select({
        machineId: updateState.machineId,
        securityCount: updateState.securityCount,
        otherCount: updateState.otherCount,
        listsRefreshedAt: updateState.listsRefreshedAt,
      })
      .from(updateState)
      .where(of(updateState.machineId))
      .all(),
  );
  const logErrorsOf = readErrorCounts(database, { machineId, now });
  const ownWarnings = listWarnings(database);
  const listsToReview = countListsToReview(database, machineId);
  const limits = readHealthLimits(database);
  const polls = new Map(services.map((service) => [service, readPollState(database, service)]));
  const ageOf = (service: MonitoringService, readAt: Date): SourceState['age'] => {
    const longest = polls.get(service)?.oldestAcceptable ?? null;
    if (longest === null) return 'off';
    return now.getTime() - readAt.getTime() > longest ? 'old' : 'current';
  };

  const describe = ({
    id,
    kind,
    lifecycle,
    alwaysOn,
    trafficAllowanceTb,
    trafficCounting,
  }: (typeof machines)[number]) => {
    const rowOf = (service: MonitoringService) => snapshots.get(id)?.find(({ integration }) => integration === service);
    const pulseRow = rowOf('pulse');
    const tailscaleRow = rowOf('tailscale');
    const networkRow = rowOf('network');
    const network = networkSnapshotSchema.safeParse(networkRow?.payload).data ?? null;
    const trueNasRow = rowOf('truenas');
    const trueNasOfPulse = readPulseTrueNas(pulseRow?.payload);
    const trueNasReading = chooseTrueNasReading(
      snapshots.get(id) ?? [],
      (source, readAt) => ageOf(source, readAt) === 'current',
    );
    const pulseUsage = usageSchema.safeParse(pulseRow?.payload).data ?? null;
    const device = tailscaleSnapshotSchema.safeParse(tailscaleRow?.payload).data ?? null;
    const sources: SourceState[] = [];
    const add = (service: MonitoringService, isUp: boolean | null, readAt: Date) =>
      sources.push({ label: monitoringServices[service], isUp, readAt, age: ageOf(service, readAt) });
    // Pulse repeats the last values and the status of a TrueNAS system that is off.
    const pulseReadAt = trueNasOfPulse ? new Date(trueNasOfPulse.readAt) : pulseRow?.fetchedAt;
    if (pulseReadAt && pulseUsage) add('pulse', pulseUsage.isUp, pulseReadAt);
    if (tailscaleRow && device) add('tailscale', device.isOnline, tailscaleRow.fetchedAt);
    if (networkRow && network) add('network', network.isUp, networkRow.fetchedAt);
    // It answered then. When it stops, the reading gets old, because the API can fail while the system works.
    const hasOwnAnswer = trueNasSnapshotSchema.safeParse(trueNasRow?.payload).data?.data;
    if (trueNasRow && hasOwnAnswer) add('truenas', true, trueNasRow.fetchedAt);
    const storageLoginAt = kind === 'sftp' ? readSftpSnapshot(database, id)?.lastLogin?.at : undefined;
    if (storageLoginAt) {
      const readAt = new Date(storageLoginAt);
      const longest = readOldestAcceptable(database, 'sftp_login_check', id);
      const isOld = longest !== null && now.getTime() - readAt.getTime() > longest;
      sources.push({
        label: 'SFTP login',
        isUp: true,
        readAt,
        age: longest === null ? 'off' : isOld ? 'old' : 'current',
      });
    }
    const isReadNow = (service: MonitoringService) =>
      sources.some(({ label, age }) => label === monitoringServices[service] && age === 'current');

    const usage = trueNasReading ? describeTrueNasUsage(trueNasReading.data) : pulseUsage;
    const usageReadAt = trueNasReading?.readAt ?? pulseRow?.fetchedAt;
    const isUsageCurrent = trueNasReading ? trueNasReading.isCurrent : isReadNow('pulse');

    // A key that is no longer looked at can have been renewed.
    const watchedDevice = tailscaleRow && ageOf('tailscale', tailscaleRow.fetchedAt) !== 'off' ? device : null;
    const memoryPercent = percentOf(usage?.memoryUsedBytes ?? null, usage?.memoryTotalBytes ?? null);
    const diskPercent = percentOf(usage?.diskUsedBytes ?? null, usage?.diskTotalBytes ?? null);
    const [period] = periods.get(id) ?? [];
    const trafficTb = period ? toTerabytes(countTraffic(period, trafficCounting)) : null;
    const trafficPercent = percentOf(trafficTb, trafficAllowanceTb);
    const found = describeFindings(findings.get(id) ?? [], now);

    const warnings = [
      ...(ownWarnings.get(id) ?? []),
      ...found.warnings,
      // How full something was hours ago says nothing about now.
      ...(trueNasReading?.isCurrent ? describeFullPools(trueNasReading.data, limits) : []),
      ...(!trueNasReading && isUsageCurrent && diskPercent !== null && diskPercent >= limits.diskPercent
        ? [`Disk ${diskPercent}% full`]
        : []),
      ...(isUsageCurrent && memoryPercent !== null && memoryPercent >= limits.memoryPercent
        ? [`RAM ${memoryPercent}% used`]
        : []),
      ...(trafficPercent !== null && trafficPercent >= limits.trafficPercent
        ? [`Traffic at ${trafficPercent}% of its allowance`]
        : []),
      ...(watchedDevice?.isRemoved ? ['No longer on your tailnet'] : []),
      describeKeyExpiry(watchedDevice?.keyExpiresAt ?? null, limits, now),
    ].filter((text) => text !== null);

    const seenAt = [
      ...(pulseReadAt && pulseUsage?.isUp ? [pulseReadAt.getTime()] : []),
      ...(trueNasRow && hasOwnAnswer ? [trueNasRow.fetchedAt.getTime()] : []),
      ...(storageLoginAt ? [new Date(storageLoginAt).getTime()] : []),
      ...(tailscaleRow && device?.isOnline ? [tailscaleRow.fetchedAt.getTime()] : []),
      ...(device?.lastSeenAt ? [new Date(device.lastSeenAt).getTime()] : []),
      ...(network?.lastUpAt ? [new Date(network.lastUpAt).getTime()] : []),
    ];
    const lastSeen = seenAt.length > 0 ? Math.max(...seenAt) : null;
    const [waiting] = updates.get(id) ?? [];
    const update = trueNasReading?.data.update;
    return {
      ...describeStatus({
        lifecycle,
        alwaysOn,
        sources,
        criticals: found.criticals,
        warnings,
        tasks: listsToReview.has(id) ? [describeListsToReview(listsToReview.get(id) ?? 0)] : [],
        comparableMilliseconds,
      }),
      sources: sources.map(({ readAt, ...source }) => ({ ...source, readAt: formatMoment(readAt) })),
      usage: usage &&
        usageReadAt && {
          cpuPercent: usage.cpuPercent,
          memoryUsedBytes: usage.memoryUsedBytes,
          diskUsedBytes: usage.diskUsedBytes,
          readAt: formatMoment(usageReadAt),
          isCurrent: isUsageCurrent,
        },
      trueNas: trueNasReading,
      logErrors: logErrorsOf(id),
      /** In the billing period that runs now. Null while nothing counts it. */
      trafficTb,
      updatesWaiting: update
        ? {
            // It says nothing about which of its versions close a hole.
            security: update.problem ? null : 0,
            other: update.problem ? null : Number(update.newVersion !== null),
            areListsOld: !trueNasReading.isCurrent,
          }
        : waiting
          ? { security: waiting.securityCount, other: waiting.otherCount, areListsOld: areListsOld(waiting, now) }
          : null,
      lastSeen: lastSeen === null ? null : { at: formatMoment(new Date(lastSeen)), sortKey: lastSeen },
    };
  };
  return new Map(machines.map((row) => [row.id, describe(row)]));
}
