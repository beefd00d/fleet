import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  checkDefinitions,
  isCheckKey,
  longestUnknownMilliseconds,
  shownCheckStates,
  taskDefinitions,
  type ChangeResult,
  type CheckHistoryEntry,
  type ChecksPage,
  type CheckSeverity,
  type MachineChecks,
  type ShownCheck,
  type ShownCheckState,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { checkResult, event, expectedState, machine, scheduleRun, taskRequest } from '../database/schema';
import type { EventType } from '../events/events';
import { formatMoment } from '../formatMoment';
import { readHomePorts } from '../home/homeSnapshots';
import { listCheckedMachines } from '../machines/checkedMachines';
import { requestTask } from '../schedules/schedules';
import { isReadingTrueNas } from '../trueNas/describeTrueNas';
import { listWatchedTrueNas } from '../trueNas/trueNasSnapshot';
import { markOfDifference, markOfList } from './accept';
import { compareSeverity, readActual, type Actual } from './compare';
import { readOutsideMachineId } from './outsideMachine';
import { isFirewallSkipped } from './saveResults';

const historyShown = 100;
const historyTypes = ['check_changed', 'check_accepted'] satisfies EventType[];
const nameOf = (name: string | null, label: string | null) => name ?? label ?? 'A machine without a name';

type ResultRow = typeof checkResult.$inferSelect;

function stateOf(row: ResultRow, { isReviewed, items }: Actual): ShownCheckState {
  if (row.status !== 'unknown') return row.status;
  if (row.unknownSince) return 'unknown';
  // With nothing to look at there is nothing to review.
  return isReviewed || items.length === 0 ? 'not_checked' : 'not_reviewed';
}

const isTooLong = ({ unknownSince }: ResultRow, now: Date) =>
  unknownSince !== null && now.getTime() - unknownSince.getTime() > longestUnknownMilliseconds;

/** The results of the machines that Fleet checks now. Those of others are old and say nothing. */
function listChecks(database: Reader, machineId: string | null, now: Date): ShownCheck[] {
  const checked = [...listCheckedMachines(database), ...listWatchedTrueNas(database)].map(({ id }) => id);
  const machineIds = machineId === null ? checked : checked.filter((id) => id === machineId);
  const accepted = new Map(
    database
      .select()
      .from(expectedState)
      .where(inArray(expectedState.machineId, machineIds))
      .all()
      .map((row) => [`${row.machineId} ${row.checkKey}`, row]),
  );
  return database
    .select({ row: checkResult, name: machine.name, label: machine.providerLabel })
    .from(checkResult)
    .innerJoin(machine, eq(checkResult.machineId, machine.id))
    .where(inArray(checkResult.machineId, machineIds))
    .all()
    .flatMap(({ row, name, label }): ShownCheck[] => {
      const { checkKey: key } = row;
      if (!isCheckKey(key)) return [];
      const actual = readActual(row);
      const expectation = accepted.get(`${row.machineId} ${key}`);
      return [
        {
          machineId: row.machineId,
          machineName: nameOf(name, label),
          key,
          title: checkDefinitions[key].title,
          area: checkDefinitions[key].area,
          state: stateOf(row, actual),
          severity: row.severity,
          differences: (row.differences ?? []).map((difference) => ({
            ...difference,
            firstSeenAt: formatMoment(new Date(difference.firstSeenAt)),
            mark: markOfDifference(difference),
          })),
          note: [actual.problem, actual.notChecked].filter(Boolean).join('. ') || null,
          unknownSince: row.unknownSince && formatMoment(row.unknownSince),
          isUnknownTooLong: isTooLong(row, now),
          review:
            actual.isReviewed || actual.items.length === 0
              ? null
              : { lines: actual.items.map(({ value }) => value), mark: markOfList(actual) },
          accepted: expectation
            ? { by: expectation.setBy, reason: expectation.reason, at: formatMoment(expectation.updatedAt) }
            : null,
          checkedAt: formatMoment(row.checkedAt),
        },
      ];
    })
    .sort(compareChecks);
}

/** Something that is open counts, also while the check cannot run. */
const rankOf = ({ state, differences }: ShownCheck) => (differences.length > 0 ? 0 : shownCheckStates.indexOf(state));

const compareChecks = (first: ShownCheck, second: ShownCheck) =>
  rankOf(first) - rankOf(second) ||
  compareSeverity(first.severity, second.severity) ||
  Number(second.isUnknownTooLong) - Number(first.isUnknownTooLong) ||
  first.machineName.localeCompare(second.machineName) ||
  first.title.localeCompare(second.title);

const listHistory = (database: Reader, machineId: string | null): CheckHistoryEntry[] =>
  database
    .select({ entry: event, name: machine.name, label: machine.providerLabel })
    .from(event)
    .leftJoin(machine, eq(event.machineId, machine.id))
    .where(and(inArray(event.type, historyTypes), machineId === null ? undefined : eq(event.machineId, machineId)))
    .orderBy(desc(event.createdAt))
    .limit(historyShown)
    .all()
    .map(({ entry, name, label }) => ({
      id: entry.id,
      machineId: entry.machineId,
      machineName: entry.machineId && nameOf(name, label),
      message: entry.message,
      actor: entry.actor,
      at: formatMoment(entry.createdAt),
    }));

const isFullCheck = (table: typeof taskRequest | typeof scheduleRun, machineId: string | null) =>
  and(eq(table.taskKey, 'full_check'), machineId === null ? undefined : eq(table.machineId, machineId));

const isChecking = (database: Reader, machineId: string | null) =>
  Boolean(
    database.select({ id: taskRequest.id }).from(taskRequest).where(isFullCheck(taskRequest, machineId)).get() ??
    database
      .select({ id: scheduleRun.id })
      .from(scheduleRun)
      .where(and(isFullCheck(scheduleRun, machineId), isNull(scheduleRun.finishedAt)))
      .get(),
  );

/** For a gateway, but not soon after another look: an internet provider can take that for an attack. One look asks every home. */
function isHomeLookWanted(database: Reader, targets: { id: string }[]): boolean {
  const gateways = database.select({ id: machine.id }).from(machine).where(eq(machine.isHomeGateway, true)).all();
  const earliest = Date.now() - taskDefinitions.home_ports_check.minimumSeconds * 1000;
  const wasLookedAt = ({ id }: { id: string }) => {
    const checkedAt = readHomePorts(database, id)?.data.checkedAt;
    return Boolean(checkedAt) && new Date(checkedAt ?? 0).getTime() > earliest;
  };
  return gateways.some(({ id }) => targets.some((target) => target.id === id)) && !gateways.some(wasLookedAt);
}

/** Asks for a full check of one machine, or of all. A TrueNAS system is asked over its API, and no login is made there. The worker does it within seconds, or when a job on the machine has ended. */
export function checkNow(database: Database, machineId: string | null, actor: string): ChangeResult {
  return database.transaction((transaction): ChangeResult => {
    const targets = listCheckedMachines(transaction).filter(({ id }) => machineId === null || id === machineId);
    const trueNas = listWatchedTrueNas(transaction).filter(({ id }) => machineId === null || id === machineId);
    if (targets.length + trueNas.length === 0) {
      return {
        ok: false,
        problem: machineId === null ? 'There is no machine that Fleet checks yet' : 'Fleet does not check this machine',
      };
    }
    for (const { id } of targets) requestTask(transaction, { taskKey: 'full_check', machineId: id, actor });
    if (trueNas.length > 0) requestTask(transaction, { taskKey: 'truenas_read', machineId: null, actor });
    if (isHomeLookWanted(transaction, targets)) {
      requestTask(transaction, { taskKey: 'home_ports_check', machineId: null, actor });
    }
    return { ok: true };
  });
}

/** All that is not right, worst first. */
export function readChecksPage(database: Reader, now = new Date()): ChecksPage {
  const checks = listChecks(database, null, now);
  const known = new Set(checks.map(({ machineId }) => machineId));
  return {
    checks: checks.filter(({ state }) => state !== 'ok'),
    checkedMachines: known.size,
    history: listHistory(database, null),
    waiting: listCheckedMachines(database)
      .filter(({ id }) => !known.has(id))
      .map(({ id, name }) => ({ id, name: nameOf(name, null) })),
    isChecking: isChecking(database, null) || isReadingTrueNas(database),
    hasOutsideMachine: readOutsideMachineId(database) !== null,
  };
}

export function readMachineChecks(database: Reader, machineId: string, now = new Date()): MachineChecks {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const isChecked = listCheckedMachines(database).some(({ id }) => id === machineId);
  const isTrueNas = listWatchedTrueNas(database).some(({ id }) => id === machineId);
  const expectations = database.select().from(expectedState).where(eq(expectedState.machineId, machineId)).all();
  return {
    isChecked: isChecked || isTrueNas,
    checks: listChecks(database, machineId, now),
    isFirewallSkipped: Boolean(target && isChecked && isFirewallSkipped(target, expectations)),
    isChecking: isTrueNas ? isReadingTrueNas(database) : isChecking(database, machineId),
  };
}

export interface Finding {
  machineId: string;
  machineName: string;
  title: string;
  severity: CheckSeverity;
  text: string;
  /** Stays the same while the finding does. */
  mark: string;
}

/** What the daily summary and the dashboard tell the owner, worst first. A machine that does not answer is one finding, not thirty. */
export function listFindings(database: Reader, now = new Date()): Finding[] {
  const checks = listChecks(database, null, now);
  const open = checks.flatMap(({ machineId, machineName, title, differences }) =>
    differences.map(({ severity, actual, expected, mark }) => ({
      machineId,
      machineName,
      title,
      severity,
      text: actual ?? `Not there any more: ${expected ?? 'unknown'}`,
      mark,
    })),
  );
  const silent = new Map<string, Finding>();
  for (const { machineId, machineName, note, isUnknownTooLong } of checks) {
    if (!isUnknownTooLong) continue;
    silent.set(`${machineId} ${note}`, {
      machineId,
      machineName,
      title: 'Checks that could not run for a day',
      severity: 'warning',
      text: note ?? 'No reason is known',
      mark: `unknown ${note}`,
    });
  }
  return [...open, ...silent.values()].sort((first, second) => compareSeverity(first.severity, second.severity));
}
