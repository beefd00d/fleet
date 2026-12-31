import { and, eq, gt, inArray, lte, ne } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import {
  checkAreas,
  checkDefinitions,
  isCheckKey,
  monitoringServices,
  networkSnapshotSchema,
  oldestAcceptable,
  taskDefinitions,
  type HealthLimits,
  type MonitoringService,
} from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult, machine, snapshot, trafficPeriod, updateState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { areListsOld } from '../updatesOfMachines/updateUrgency';
import { pollOf, readPollState } from '../integrations/integrationHealth';
import { tailscaleSnapshotSchema } from '../integrations/tailscaleDevices';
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
  const isBlind = rows.some(
    ({ status, unknownSince }) =>
      status === 'unknown' && unknownSince && now.getTime() - unknownSince.getTime() > millisecondsPerDay,
  );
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
      ...(isBlind ? ['Checks have not worked for over a day'] : []),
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
  const ownWarnings = listWarnings(database);
  const limits = readHealthLimits(database);
  const polls = new Map(services.map((service) => [service, readPollState(database, service)]));
  const ageOf = (service: MonitoringService, readAt: Date): SourceState['age'] => {
    const longest = polls.get(service)?.oldestAcceptable ?? null;
    if (longest === null) return 'off';
    return now.getTime() - readAt.getTime() > longest ? 'old' : 'current';
  };

  const describe = ({ id, lifecycle, alwaysOn, trafficAllowanceTb, trafficCounting }: (typeof machines)[number]) => {
    const rowOf = (service: MonitoringService) => snapshots.get(id)?.find(({ integration }) => integration === service);
    const pulseRow = rowOf('pulse');
    const tailscaleRow = rowOf('tailscale');
    const networkRow = rowOf('network');
    const network = networkSnapshotSchema.safeParse(networkRow?.payload).data ?? null;
    const usage = usageSchema.safeParse(pulseRow?.payload).data ?? null;
    const device = tailscaleSnapshotSchema.safeParse(tailscaleRow?.payload).data ?? null;
    const sources: SourceState[] = [];
    const add = (service: MonitoringService, isUp: boolean | null, readAt: Date) =>
      sources.push({ label: monitoringServices[service], isUp, readAt, age: ageOf(service, readAt) });
    if (pulseRow && usage) add('pulse', usage.isUp, pulseRow.fetchedAt);
    if (tailscaleRow && device) add('tailscale', device.isOnline, tailscaleRow.fetchedAt);
    if (networkRow && network) add('network', network.isUp, networkRow.fetchedAt);
    const isReadNow = (service: MonitoringService) =>
      sources.some(({ label, age }) => label === monitoringServices[service] && age === 'current');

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
      ...(isReadNow('pulse') && diskPercent !== null && diskPercent >= limits.diskPercent
        ? [`Disk ${diskPercent}% full`]
        : []),
      ...(isReadNow('pulse') && memoryPercent !== null && memoryPercent >= limits.memoryPercent
        ? [`RAM ${memoryPercent}% used`]
        : []),
      ...(trafficPercent !== null && trafficPercent >= limits.trafficPercent
        ? [`Traffic at ${trafficPercent}% of its allowance`]
        : []),
      ...(watchedDevice?.isRemoved ? ['No longer on your tailnet'] : []),
      describeKeyExpiry(watchedDevice?.keyExpiresAt ?? null, limits, now),
    ].filter((text) => text !== null);

    const seenAt = [
      ...(pulseRow && usage?.isUp ? [pulseRow.fetchedAt.getTime()] : []),
      ...(tailscaleRow && device?.isOnline ? [tailscaleRow.fetchedAt.getTime()] : []),
      ...(device?.lastSeenAt ? [new Date(device.lastSeenAt).getTime()] : []),
      ...(network?.lastUpAt ? [new Date(network.lastUpAt).getTime()] : []),
    ];
    const lastSeen = seenAt.length > 0 ? Math.max(...seenAt) : null;
    const [waiting] = updates.get(id) ?? [];
    return {
      ...describeStatus({
        lifecycle,
        alwaysOn,
        sources,
        criticals: found.criticals,
        warnings,
        comparableMilliseconds,
      }),
      sources: sources.map(({ readAt, ...source }) => ({ ...source, readAt: formatMoment(readAt) })),
      usage: usage &&
        pulseRow && {
          cpuPercent: usage.cpuPercent,
          memoryUsedBytes: usage.memoryUsedBytes,
          diskUsedBytes: usage.diskUsedBytes,
          readAt: formatMoment(pulseRow.fetchedAt),
          isCurrent: isReadNow('pulse'),
        },
      /** In the billing period that runs now. Null while nothing counts it. */
      trafficTb,
      updatesWaiting: waiting
        ? { security: waiting.securityCount, other: waiting.otherCount, areListsOld: areListsOld(waiting, now) }
        : null,
      lastSeen: lastSeen === null ? null : { at: formatMoment(new Date(lastSeen)), sortKey: lastSeen },
    };
  };
  return new Map(machines.map((row) => [row.id, describe(row)]));
}

function groupByMachine<Row extends { machineId: string }>(rows: Row[]): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.machineId);
    if (group) group.push(row);
    else groups.set(row.machineId, [row]);
  }
  return groups;
}
