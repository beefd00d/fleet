import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import {
  certificateWarningDays,
  uptimeDays,
  wordOutage,
  type AddressFamily,
  type MonitorSettings,
  type ShownFamily,
  type ShownIncident,
  type ShownMonitor,
  type ShownPlace,
  type UptimePage,
  type UptimeShare,
} from '../../shared';
import type { Reader } from '../database/connection';
import {
  incident,
  integrationState,
  machine,
  monitor,
  monitorLocation,
  monitorResult,
  monitorResultHour,
  monitorState,
} from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readHeartbeatAddress } from '../integrations/heartbeatAccess';
import { readSchedule } from '../schedules/schedules';
import type { SecretSettings } from '../secrets/queuedLogins';
import { readPauses } from './announcements';
import { describeDuration } from './describeDuration';
import { readExclusions } from './exclusions';
import { isConfirming } from './judgeMonitor';
import { readRolledUntil, resultCounts } from './rollUp';

const day = 86_400_000;
const longestDays = Math.max(...uptimeDays);
const incidentsShown = 10;
const wholePercent = 100;
/** So that a single failure in 90 days does not show as 100%. */
const percentDigits = 2;

type Monitor = typeof monitor.$inferSelect;
type State = typeof monitorState.$inferSelect;

/** All monitors, or those of one machine. */
export function readUptime(
  database: Reader,
  settings: SecretSettings,
  { machineId, now = new Date() }: { machineId?: string; now?: Date } = {},
): UptimePage {
  const isOwn = machineId === undefined ? undefined : eq(monitor.machineId, machineId);
  const monitors = database
    .select({ target: monitor, machineName: machine.name })
    .from(monitor)
    .leftJoin(machine, eq(monitor.machineId, machine.id))
    .where(isOwn)
    .orderBy(asc(monitor.name))
    .all();
  const poll = database.select().from(integrationState).where(eq(integrationState.integration, 'uptime')).get();
  const describe = monitors.length > 0 ? prepareMonitors(database, isOwn, now) : undefined;
  return {
    monitors: describe ? monitors.map(({ target, machineName }) => describe(target, machineName)) : [],
    hasHeartbeat: readHeartbeatAddress(settings).state === 'set',
    isScheduleOn: readSchedule(database, 'monitors_check').enabled,
    problem: poll?.problem ?? null,
    isCentralRegistered: Boolean(
      database.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get(),
    ),
  };
}

const keyOf = (monitorId: string, family: AddressFamily, place = '') => [monitorId, family, place].join(' ');
const sumOf = (value: AnySQLiteColumn) => sql<number>`coalesce(sum(${value}), 0)`;

interface Counts {
  ok: number;
  failed: number;
  unknown: number;
}
const noCounts: Counts = { ok: 0, failed: 0, unknown: 0 };
const addCounts = (first: Counts, second: Counts): Counts => ({
  ok: first.ok + second.ok,
  failed: first.failed + second.failed,
  unknown: first.unknown + second.unknown,
});

/** Reads everything of these monitors at once, and returns how to describe one of them. */
function prepareMonitors(database: Reader, isOwn: ReturnType<typeof eq> | undefined, now: Date) {
  const states = database
    .select({ state: monitorState })
    .from(monitorState)
    .innerJoin(monitor, eq(monitorState.monitorId, monitor.id))
    .where(isOwn)
    .all()
    .map(({ state }) => state);
  const locations = database
    .select({ monitorId: monitorLocation.monitorId, machineId: monitorLocation.machineId })
    .from(monitorLocation)
    .all();
  const machineNames = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map(({ id, name }) => [id, name ?? 'A machine without a name']),
  );
  const incidents = database
    .select({ one: incident })
    .from(incident)
    .innerJoin(monitor, eq(incident.monitorId, monitor.id))
    .where(and(isOwn, or(isNull(incident.endedAt), gte(incident.endedAt, new Date(now.getTime() - longestDays * day)))))
    .orderBy(desc(incident.startedAt))
    .all()
    .map(({ one }) => one);
  const latest = database
    .select({ result: monitorResult })
    .from(monitorState)
    .innerJoin(monitor, eq(monitorState.monitorId, monitor.id))
    // SQLite keeps the order of a cross join, so it does not begin with all results.
    .crossJoin(monitorResult)
    .where(
      and(
        isOwn,
        eq(monitorResult.monitorId, monitorState.monitorId),
        eq(monitorResult.addressFamily, monitorState.addressFamily),
        eq(monitorResult.checkedAt, monitorState.checkedAt),
      ),
    )
    .all()
    .map(({ result }) => result);
  const counts = readCounts(database, isOwn, now);
  const averages = readAverages(database, isOwn, now);
  const exclusions = readExclusions(database);
  const findPause = readPauses(database, now);

  const showPlaces = (monitorId: string, family: AddressFamily): ShownPlace[] => [
    ...latest
      .filter((result) => result.monitorId === monitorId && result.addressFamily === family)
      .map(({ fromMachineId, ok, error, statusCode, responseMs }) => ({
        name: machineNames.get(fromMachineId) ?? '',
        state: ok === null ? ('unknown' as const) : ok ? ('ok' as const) : ('failed' as const),
        text: error ?? (statusCode === null ? 'Works' : `Works, responds with status ${statusCode}`),
        responseMs: ok ? responseMs : null,
        averageMs: averages.get(keyOf(monitorId, family, fromMachineId)) ?? null,
      })),
    ...(exclusions[monitorId] ?? [])
      .filter((entry) => entry.family === family && machineNames.has(entry.machineId))
      .map(({ machineId, reason }) => ({
        name: machineNames.get(machineId) ?? '',
        state: 'excluded' as const,
        text: reason,
        responseMs: null,
        averageMs: null,
      })),
  ];
  const showFamily = ({ monitorId, addressFamily, ...state }: State): ShownFamily => ({
    family: addressFamily,
    state: state.state,
    since: formatMoment(state.stateSince),
    checkedAt: formatMoment(state.checkedAt, 'medium'),
    isConfirming: isConfirming(state),
    places: showPlaces(monitorId, addressFamily),
    uptime: uptimeDays.map((days, index) =>
      describeShare(days, counts.get(keyOf(monitorId, addressFamily))?.[index] ?? noCounts),
    ),
    certificate: state.certificateExpiresAt && {
      expiresAt: formatMoment(state.certificateExpiresAt),
      isSoon: state.certificateExpiresAt.getTime() - now.getTime() < certificateWarningDays * day,
    },
  });
  const describePause = (target: Monitor): string | null => {
    const pause = findPause(target);
    if (pause === 'owner' && target.pausedUntil) return `Alerts are paused until ${formatMoment(target.pausedUntil)}`;
    return pause === 'machine'
      ? 'Alerts are paused, because Fleet works on its machine or the machine is not in use'
      : null;
  };
  return (target: Monitor, machineName: string | null): ShownMonitor => ({
    id: target.id,
    name: target.name,
    machine:
      target.machineId === null ? null : { id: target.machineId, name: machineName ?? 'A machine without a name' },
    enabled: target.enabled,
    pause: target.enabled ? describePause(target) : null,
    isPausedByOwner: target.pausedUntil !== null && target.pausedUntil > now,
    settings: readSettings(
      target,
      locations.filter(({ monitorId }) => monitorId === target.id).map((place) => place.machineId),
    ),
    families: target.enabled
      ? states
          .filter(({ monitorId }) => monitorId === target.id)
          .sort((first, second) => first.addressFamily.localeCompare(second.addressFamily))
          .map(showFamily)
      : [],
    incidents: incidents
      .filter(({ monitorId }) => monitorId === target.id)
      .slice(0, incidentsShown)
      .map((one) => showIncident(one, now)),
  });
}

const readSettings = (target: Monitor, placeIds: string[]): MonitorSettings => ({
  monitorId: target.id,
  name: target.name,
  machineId: target.machineId,
  type: target.type,
  target: target.target,
  port: target.port,
  addressFamily: target.addressFamily,
  expect: target.expect,
  expectedStatus: target.expectedStatus ?? [],
  followRedirects: target.followRedirects,
  verifyTls: target.verifyTls,
  reach: target.reach,
  intervalSeconds: target.intervalSeconds,
  timeoutSeconds: target.timeoutSeconds,
  failuresBeforeAlert: target.failuresBeforeAlert,
  placeIds,
});

const showIncident = (
  { id, addressFamily, startedAt, endedAt, locationsFailing, cause }: typeof incident.$inferSelect,
  now: Date,
): ShownIncident => ({
  id,
  family: addressFamily,
  startedAt: formatMoment(startedAt),
  endedAt: endedAt && formatMoment(endedAt),
  duration: describeDuration((endedAt ?? now).getTime() - startedAt.getTime()),
  places: locationsFailing,
  cause,
});

/** Rounded down, so that only what never failed shows as 100%. */
const describePercent = (part: number, whole: number): string => {
  const factor = 10 ** percentDigits;
  return `${Math.floor((part / whole) * wholePercent * factor) / factor}%`;
};

function describeShare(days: UptimeShare['days'], { ok, failed, unknown }: Counts): UptimeShare {
  const known = ok + failed;
  return {
    days,
    upPercent: known === 0 ? null : describePercent(ok, known),
    unknownPercent: unknown === 0 ? null : describePercent(unknown, known + unknown),
  };
}

/** For each monitor and family, one entry for each of `uptimeDays`: the hours that are added up, and the single results since then. */
function readCounts(database: Reader, isOwn: ReturnType<typeof eq> | undefined, now: Date): Map<string, Counts[]> {
  const starts = uptimeDays.map((days) => new Date(now.getTime() - days * day));
  const rolledUntil = new Date(readRolledUntil(database));
  const totals = new Map<string, Counts[]>();
  const add = (monitorId: string, family: AddressFamily, index: number, counts: Counts) => {
    const key = keyOf(monitorId, family);
    const all = totals.get(key) ?? uptimeDays.map(() => noCounts);
    all[index] = addCounts(all[index] ?? noCounts, counts);
    totals.set(key, all);
  };
  starts.forEach((start, index) => {
    // One query for each, because the shorter ones are much smaller than the longest.
    database
      .select({
        monitorId: monitorResultHour.monitorId,
        family: monitorResultHour.addressFamily,
        ok: sumOf(monitorResultHour.okCount),
        failed: sumOf(monitorResultHour.failedCount),
        unknown: sumOf(monitorResultHour.unknownCount),
      })
      .from(monitor)
      // SQLite keeps the order of a cross join. By machine and family too, its index leads to these days and not through a whole year.
      .crossJoin(machine)
      .crossJoin(monitorResultHour)
      .where(
        and(
          isOwn,
          eq(monitorResultHour.monitorId, monitor.id),
          eq(monitorResultHour.fromMachineId, machine.id),
          inArray(monitorResultHour.addressFamily, ['ipv4', 'ipv6']),
          gte(monitorResultHour.hourStart, start),
        ),
      )
      .groupBy(monitorResultHour.monitorId, monitorResultHour.addressFamily)
      .all()
      .forEach(({ monitorId, family, ...counts }) => add(monitorId, family, index, counts));
  });
  database
    .select({
      monitorId: monitorResult.monitorId,
      family: monitorResult.addressFamily,
      ok: resultCounts.okCount,
      failed: resultCounts.failedCount,
      unknown: resultCounts.unknownCount,
    })
    .from(monitor)
    .crossJoin(monitorResult)
    .where(and(isOwn, eq(monitorResult.monitorId, monitor.id), gte(monitorResult.checkedAt, rolledUntil)))
    .groupBy(monitorResult.monitorId, monitorResult.addressFamily)
    .all()
    .forEach(({ monitorId, family, ...counts }) =>
      uptimeDays.forEach((_days, index) => add(monitorId, family, index, counts)),
    );
  return totals;
}

/** Of the answers of about the last day, by monitor, family and place: the hours that are added up, and the single results since then. */
function readAverages(database: Reader, isOwn: ReturnType<typeof eq> | undefined, now: Date): Map<string, number> {
  const hours = database
    .select({
      monitorId: monitorResultHour.monitorId,
      family: monitorResultHour.addressFamily,
      machineId: monitorResultHour.fromMachineId,
      answers: sumOf(monitorResultHour.okCount),
      total: sql<number>`coalesce(sum(${monitorResultHour.averageResponseMs} * ${monitorResultHour.okCount}), 0)`,
    })
    .from(monitor)
    .crossJoin(machine)
    .crossJoin(monitorResultHour)
    .where(
      and(
        isOwn,
        eq(monitorResultHour.monitorId, monitor.id),
        eq(monitorResultHour.fromMachineId, machine.id),
        inArray(monitorResultHour.addressFamily, ['ipv4', 'ipv6']),
        gte(monitorResultHour.hourStart, new Date(now.getTime() - day)),
        isNotNull(monitorResultHour.averageResponseMs),
      ),
    )
    .groupBy(monitorResultHour.monitorId, monitorResultHour.addressFamily, monitorResultHour.fromMachineId)
    .all();
  const single = database
    .select({
      monitorId: monitorResult.monitorId,
      family: monitorResult.addressFamily,
      machineId: monitorResult.fromMachineId,
      answers: sql<number>`count(${monitorResult.responseMs})`,
      total: sumOf(monitorResult.responseMs),
    })
    .from(monitor)
    .crossJoin(monitorResult)
    .where(
      and(
        isOwn,
        eq(monitorResult.monitorId, monitor.id),
        eq(monitorResult.ok, true),
        gte(monitorResult.checkedAt, new Date(readRolledUntil(database))),
      ),
    )
    .groupBy(monitorResult.monitorId, monitorResult.addressFamily, monitorResult.fromMachineId)
    .all();
  const sums = new Map<string, { answers: number; total: number }>();
  for (const { monitorId, family, machineId, answers, total } of [...hours, ...single]) {
    const key = keyOf(monitorId, family, machineId);
    const sum = sums.get(key) ?? { answers: 0, total: 0 };
    sums.set(key, { answers: sum.answers + answers, total: sum.total + total });
  }
  return new Map(
    [...sums].flatMap(([key, { answers, total }]) =>
      answers > 0 ? [[key, Math.round(total / answers)] as const] : [],
    ),
  );
}

/** The monitors of a machine that are down now. */
export const listDownMonitors = (database: Reader, machineId: string): { id: string; name: string }[] =>
  database
    .select({ id: monitor.id, name: monitor.name })
    .from(monitor)
    .innerJoin(incident, and(eq(incident.monitorId, monitor.id), isNull(incident.endedAt)))
    .where(and(eq(monitor.enabled, true), eq(monitor.machineId, machineId)))
    .groupBy(monitor.id)
    .orderBy(asc(monitor.name))
    .all();

/** The monitors of a machine that were not looked at since then, or whose failure is not confirmed yet. */
export const listUnsureMonitors = (database: Reader, machineId: string, since: Date): { name: string }[] =>
  readSchedule(database, 'monitors_check').enabled
    ? database
        .select({ name: monitor.name, state: monitorState })
        .from(monitor)
        .leftJoin(monitorState, eq(monitorState.monitorId, monitor.id))
        .where(and(eq(monitor.enabled, true), eq(monitor.machineId, machineId)))
        .orderBy(asc(monitor.name))
        .all()
        .filter(({ state }) => state === null || state.checkedAt <= since || isConfirming(state))
    : [];

/** For the status of a machine, as short sentences. */
export const listMonitorWarnings = (database: Reader): { machineId: string; text: string }[] =>
  database
    .select({ machineId: monitor.machineId, name: monitor.name, expect: monitor.expect, state: monitorState.state })
    .from(monitorState)
    .innerJoin(monitor, eq(monitorState.monitorId, monitor.id))
    .where(and(eq(monitor.enabled, true), or(eq(monitorState.state, 'down'), eq(monitorState.state, 'partial'))))
    // Once, also when both address families fail.
    .groupBy(monitor.id, monitorState.state)
    .orderBy(asc(monitor.name))
    .all()
    .flatMap(({ machineId, name, expect, state }) =>
      machineId === null
        ? []
        : [
            {
              machineId,
              text: `${name} ${state === 'down' ? wordOutage({ expect }).is : 'does not work from every place'}`,
            },
          ],
    );
