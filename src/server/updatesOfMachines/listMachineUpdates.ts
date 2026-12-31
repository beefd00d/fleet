import { asc, eq, sql } from 'drizzle-orm';
import { isProxmoxNode, isServer, updateUrgencies, type AllMachineUpdates, type MachineUpdatesRow } from '../../shared';
import type { Database } from '../database/connection';
import { machine, role, updateState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { listCheckedMachines } from '../machines/checkedMachines';
import { readMonitoring } from '../machines/monitoring';
import type { AccessSettings } from '../ssh/access';
import { judgeAutomaticSince, readAutomaticStates } from './automaticUpdates';
import { readUpdatesProblems } from './findUpdatesProblem';
import { formatDay } from './formatDay';
import { isListOutdated, judgeSupport, supportList } from './systemSupport';
import { describeTrueNasUpdates, judgeTrueNasUpdates } from './trueNasUpdates';
import { findShownRun } from './updateRun';
import { areListsOld, judgeUrgency } from './updateUrgency';

const toMoment = (moment: Date | null | undefined) =>
  moment ? { text: formatMoment(moment), sortKey: moment.getTime() } : null;

/** What the page Updates shows: every machine whose page has the tab Updates, the most urgent first. */
export function listMachineUpdates(
  database: Database,
  settings: AccessSettings & { FLEET_TIMEZONE: string },
  now = new Date(),
): AllMachineUpdates {
  const checked = new Set(listCheckedMachines(database).map(({ id }) => id));
  const monitoring = readMonitoring(database, { now });
  const problemOf = readUpdatesProblems(database, settings);
  const automaticOf = readAutomaticStates(database, settings.FLEET_TIMEZONE);
  const machines = database
    .select({ target: machine, roleCode: role.code, state: updateState })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(updateState, eq(updateState.machineId, machine.id))
    .where(eq(machine.lifecycle, 'active'))
    .orderBy(sql`${machine.name} is null`, asc(machine.name), asc(machine.createdAt))
    .all()
    .filter(({ target }) => isServer(target.kind))
    .map(({ target, roleCode, state }): MachineUpdatesRow => {
      const { id, name, identifier, isCentral } = target;
      const canChange = problemOf({ target, mainRoleCode: roleCode }) === null;
      const automatic = automaticOf(id);
      const monitored = monitoring.get(id);
      const isNode = isProxmoxNode(roleCode);
      const automaticSince = judgeAutomaticSince(target, roleCode, automatic);
      const trueNas = describeTrueNasUpdates(monitored?.trueNas ?? null);
      // It is no fault that a machine is switched off, and nobody can update it then.
      const isOff = monitored?.status === 'offline';
      return {
        id,
        name,
        identifier,
        isCentral,
        ...(isOff
          ? { urgency: 'offline', reasons: [] }
          : trueNas
            ? { urgency: judgeTrueNasUpdates(trueNas), reasons: [] }
            : state
              ? judgeUrgency(state, { automaticSince, canLackSupportEnd: isNode, now })
              : { urgency: checked.has(id) ? 'unknown' : 'not_checked', reasons: [] }),
        trueNas,
        waiting: trueNas
          ? (monitored?.updatesWaiting ?? null)
          : state && {
              security: state.securityCount,
              other: state.otherCount,
              areListsOld: areListsOld(state, now),
            },
        paidPlanCount: state?.paidPlanCount ?? null,
        listsRefreshedAt: toMoment(state?.listsRefreshedAt)?.text ?? null,
        restartNeeded: state?.restartNeeded ?? null,
        restartNeededSince: toMoment(state?.restartNeededSince),
        lastAutoSuccess: toMoment(state?.lastAutoSuccessAt),
        hasAutoRunFailed: state?.lastAutoResult === 'failed',
        supportState: judgeSupport(state?.supportEnds ?? null, now),
        supportEnds: state?.supportEnds
          ? { text: formatDay(state.supportEnds), sortKey: Date.parse(state.supportEnds) }
          : null,
        canInstall: canChange,
        automaticIsOn: canChange ? automatic.isOn : null,
        notApplied: canChange ? automatic.notApplied : null,
      };
    })
    .toSorted(
      (first, second) =>
        updateUrgencies.indexOf(first.urgency) - updateUrgencies.indexOf(second.urgency) ||
        (second.waiting?.security ?? 0) - (first.waiting?.security ?? 0),
    );
  return {
    machines,
    supportDatesFrom: isListOutdated(supportList, now) ? formatDay(supportList.checkedOn) : null,
    run: findShownRun(database, now),
  };
}
