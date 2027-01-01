import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  checkDefinitions,
  homePortsCheckKey,
  isCheckKey,
  longestUnknownMilliseconds,
  sftpTaskKeys,
  shownCheckStates,
  taskDefinitions,
  titleOfFinding,
  type ChangeResult,
  type CheckDifference,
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
import { centralAuditSeconds, readCentralAuditTime } from '../setup/centralFacts';
import { newAuditAdvice } from '../firewall/findRuleProblem';
import { formatMoment } from '../formatMoment';
import { readHomePorts } from '../home/homeSnapshots';
import { listCheckedMachines, listSftpStorage } from '../machines/checkedMachines';
import { requestTask } from '../schedules/schedules';
import { findSftpStop } from '../sftp/findSftpStop';
import { readSftpEndpoint } from '../sftp/sftpSnapshot';
import { isReadingTrueNas } from '../trueNas/describeTrueNas';
import { readTrueNasReading } from '../trueNas/trueNasReading';
import { listTrueNasMachines, readTrueNasSnapshot } from '../trueNas/trueNasSnapshot';
import { markOfDifference, markOfList } from './accept';
import { compareSeverity, readActual, type Actual } from './compare';
import { overriddenGuardId } from './judges/firewall';
import { listGatewaysWithHomePorts, listJudgedMachines, listTrueNasSeenFromOutside } from './judgedMachines';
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

/** The results of the machines that Fleet checks now. Those of others are old and say nothing, except about the open ports of a home. */
function listResults(database: Reader, isAsked: (machineId: string) => boolean) {
  const judged = new Set(listJudgedMachines(database).map(({ id }) => id));
  const checked = [...new Set([...judged, ...listGatewaysWithHomePorts(database).map(({ id }) => id)])];
  const withLogin = new Set(listCheckedMachines(database).map(({ id }) => id));
  return database
    .select({ row: checkResult, name: machine.name, label: machine.providerLabel })
    .from(checkResult)
    .innerJoin(machine, eq(checkResult.machineId, machine.id))
    .where(inArray(checkResult.machineId, checked.filter(isAsked)))
    .all()
    .flatMap(({ row, name, label }) => {
      const { checkKey: key, machineId } = row;
      if (!isCheckKey(key) || (!judged.has(machineId) && key !== homePortsCheckKey)) return [];
      return [
        {
          row,
          key,
          machineName: nameOf(name, label),
          title: row.differences?.length ? titleOfFinding(key) : checkDefinitions[key].title,
          canFix: checkDefinitions[key].fix !== null && withLogin.has(machineId),
        },
      ];
    });
}

/** Fleet can undo what somebody set over the package guard only together with the package, so it leaves that alone. */
const isFixable = ({ id }: CheckDifference) => id !== overriddenGuardId;

/** What is open now on these machines, with the moment as it is saved. */
export const listOpenDifferences = (database: Reader, machineIds: ReadonlySet<string>) =>
  listResults(database, (id) => machineIds.has(id)).flatMap(({ row, ...check }) =>
    (row.differences ?? []).map((difference) => ({
      ...check,
      canFix: check.canFix && isFixable(difference),
      machineId: row.machineId,
      difference,
    })),
  );

function listChecks(database: Reader, machineId: string | null, now: Date): ShownCheck[] {
  const results = listResults(database, (id) => machineId === null || id === machineId);
  const accepted = new Map(
    database
      .select()
      .from(expectedState)
      .where(inArray(expectedState.machineId, [...new Set(results.map(({ row }) => row.machineId))]))
      .all()
      .map((row) => [`${row.machineId} ${row.checkKey}`, row]),
  );
  return results
    .map(({ row, key, machineName, title, canFix }): ShownCheck => {
      const actual = readActual(row);
      const expectation = accepted.get(`${row.machineId} ${key}`);
      return {
        machineId: row.machineId,
        machineName,
        key,
        title,
        area: checkDefinitions[key].area,
        state: stateOf(row, actual),
        severity: row.severity,
        differences: (row.differences ?? []).map((difference) => ({
          ...difference,
          firstSeenAt: formatMoment(new Date(difference.firstSeenAt)),
          mark: markOfDifference(difference),
          canFix: isFixable(difference),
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
        canFix,
        checkedAt: formatMoment(row.checkedAt),
      };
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

/** On the page of all machines only the full check counts, because one storage or another is looked at all the time. */
const isCheck = (table: typeof taskRequest | typeof scheduleRun, machineId: string | null) =>
  machineId === null
    ? eq(table.taskKey, 'full_check')
    : and(inArray(table.taskKey, ['full_check', ...sftpTaskKeys]), eq(table.machineId, machineId));

export const isChecking = (database: Reader, machineId: string | null) =>
  Boolean(
    database.select({ id: taskRequest.id }).from(taskRequest).where(isCheck(taskRequest, machineId)).get() ??
    database
      .select({ id: scheduleRun.id })
      .from(scheduleRun)
      .where(and(isCheck(scheduleRun, machineId), isNull(scheduleRun.finishedAt)))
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

/** By which ways Fleet learns something about a TrueNAS system. */
const describeWays = (database: Reader, machineId: string) => ({
  hasKey: readTrueNasSnapshot(database, machineId) !== null,
  isInPulse: readTrueNasReading(database, machineId)?.source === 'pulse',
  isSeenFromOutside: listTrueNasSeenFromOutside(database).some(({ id }) => id === machineId),
});

const listWatchedTrueNas = (database: Reader) =>
  listTrueNasMachines(database)
    .map(({ id }) => ({ id, ...describeWays(database, id) }))
    .filter(({ hasKey, isInPulse, isSeenFromOutside }) => hasKey || isInPulse || isSeenFromOutside);

/** Asks for a full check of one machine, or of all. No login is made on a TrueNAS system. The worker does it within seconds, or when a job on the machine has ended. */
export function checkNow(
  database: Database,
  { machineId, actor, auditDirectory }: { machineId: string | null; actor: string; auditDirectory: string | undefined },
): ChangeResult<{ message: string }> {
  return database.transaction((transaction): ChangeResult<{ message: string }> => {
    const targets = listCheckedMachines(transaction).filter(({ id }) => machineId === null || id === machineId);
    const trueNas = listWatchedTrueNas(transaction).filter(({ id }) => machineId === null || id === machineId);
    const storage = listSftpStorage(transaction).filter(({ id }) => machineId === null || id === machineId);
    const stops = storage.map(({ id }) => ({ id, stop: findSftpStop(readSftpEndpoint(transaction, id)) }));
    const usableStorage = stops.filter(({ stop }) => stop === null);
    if (targets.length + trueNas.length + usableStorage.length === 0) {
      const [stopped] = stops;
      if (stopped?.stop) return { ok: false, problem: stopped.stop };
      return {
        ok: false,
        problem: machineId === null ? 'There is no machine that Fleet checks yet' : 'Fleet does not check this machine',
      };
    }
    for (const { id } of targets) requestTask(transaction, { taskKey: 'full_check', machineId: id, actor });
    for (const { id } of trueNas.filter(({ isSeenFromOutside }) => isSeenFromOutside)) {
      requestTask(transaction, { taskKey: 'full_check', machineId: id, actor });
    }
    for (const { id } of usableStorage) {
      for (const taskKey of sftpTaskKeys) requestTask(transaction, { taskKey, machineId: id, actor });
    }
    if (trueNas.some(({ isInPulse }) => isInPulse)) {
      requestTask(transaction, { taskKey: 'pulse_read', machineId: null, actor });
    }
    if (trueNas.some(({ hasKey }) => hasKey)) {
      requestTask(transaction, { taskKey: 'truenas_read', machineId: null, actor });
    }
    if (isHomeLookWanted(transaction, targets)) {
      requestTask(transaction, { taskKey: 'home_ports_check', machineId: null, actor });
    }
    const isCentral = targets.some(
      ({ id }) => transaction.select().from(machine).where(eq(machine.id, id)).get()?.isCentral,
    );
    return { ok: true, message: isCentral ? describeCentralCheck(auditDirectory, targets.length) : checksNow };
  });
}

const checksNow = 'Fleet checks now. This can take 3 minutes';

/** Fleet does not run a program on its own machine, which looks at itself once an hour. */
function describeCentralCheck(auditDirectory: string | undefined, machines: number, now = new Date()): string {
  const seenAt = readCentralAuditTime(auditDirectory);
  const next = seenAt && new Date(seenAt.getTime() + centralAuditSeconds * 1000);
  const last = seenAt ? `, last at ${formatMoment(seenAt)}` : '';
  const when = next && next > now ? ` and next at about ${formatMoment(next)}` : '';
  return `${machines > 1 ? `${checksNow}. ` : ''}The machine that Fleet runs on looks at itself once an hour${last}${when}. Fleet reads that answer now. For a new one, ${newAuditAdvice} again`;
}

/** All that is not right, worst first. */
export function readChecksPage(database: Reader, now = new Date()): ChecksPage {
  const checks = listChecks(database, null, now);
  const known = new Set(checks.map(({ machineId }) => machineId));
  return {
    checks: checks.filter(({ state }) => state !== 'ok'),
    checkedMachines: known.size,
    history: listHistory(database, null),
    waiting: [...listCheckedMachines(database), ...listSftpStorage(database)]
      .filter(({ id }) => !known.has(id))
      .map(({ id, name }) => ({ id, name: nameOf(name, null) })),
    isChecking: isChecking(database, null) || isReadingTrueNas(database),
    hasOutsideMachine: readOutsideMachineId(database) !== null,
  };
}

export function readMachineChecks(database: Reader, machineId: string, now = new Date()): MachineChecks {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const isChecked = listCheckedMachines(database).some(({ id }) => id === machineId);
  const isStorage = listSftpStorage(database).some(({ id }) => id === machineId);
  const trueNas = listWatchedTrueNas(database).find(({ id }) => id === machineId);
  const expectations = database.select().from(expectedState).where(eq(expectedState.machineId, machineId)).all();
  return {
    isChecked: isChecked || isStorage || trueNas !== undefined,
    checks: listChecks(database, machineId, now),
    isFirewallSkipped: Boolean(target && isChecked && isFirewallSkipped(target, expectations)),
    isChecking: isChecking(database, machineId) || (trueNas?.hasKey === true && isReadingTrueNas(database)),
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
