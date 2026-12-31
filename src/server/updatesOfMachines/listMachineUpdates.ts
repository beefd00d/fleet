import { asc, eq, sql } from 'drizzle-orm';
import { isProxmoxNode, isServer, updateUrgencies, type AllMachineUpdates, type MachineUpdatesRow } from '../../shared';
import type { Database } from '../database/connection';
import { machine, role, updateState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { listCheckedMachines } from '../machines/checkedMachines';
import { readMonitoring } from '../machines/monitoring';
import type { AccessSettings } from '../ssh/access';
import { findUnappliedReason, readAutomaticSince, readWantedUpdates } from './automaticUpdates';
import { findUpdatesProblem } from './findUpdatesProblem';
import { formatDay } from './formatDay';
import { isListOutdated, judgeSupport, supportList } from './systemSupport';
import { judgeTrueNasUpdates, readTrueNasUpdates } from './trueNasUpdates';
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
  const machines = database
    .select({ target: machine, roleCode: role.code, state: updateState })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(updateState, eq(updateState.machineId, machine.id))
    .where(eq(machine.lifecycle, 'active'))
    .orderBy(sql`${machine.name} is null`, asc(machine.name), asc(machine.createdAt))
    .all()
    .filter(({ target }) => isServer(target.kind))
    .map(
      ({ target: { id, name, identifier, isCentral, manageLevel, createdAt }, roleCode, state }): MachineUpdatesRow => {
        const canChange = findUpdatesProblem(database, id, settings) === null;
        const { isOn } = readWantedUpdates(database, id);
        const isNode = isProxmoxNode(roleCode);
        const automaticSince = readAutomaticSince(database, { id, isCentral, manageLevel, createdAt }, roleCode);
        // It is no fault that a machine is switched off, and nobody can update it then.
        const trueNas = readTrueNasUpdates(database, id, now);
        const isOff = monitoring.get(id)?.status === 'offline';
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
            ? (monitoring.get(id)?.updatesWaiting ?? null)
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
          automaticIsOn: canChange ? isOn : null,
          notApplied: canChange ? findUnappliedReason(database, id, settings.FLEET_TIMEZONE) : null,
        };
      },
    )
    .toSorted(
      (first, second) =>
        updateUrgencies.indexOf(first.urgency) - updateUrgencies.indexOf(second.urgency) ||
        (second.waiting?.security ?? 0) - (first.waiting?.security ?? 0),
    );
  return { machines, supportDatesFrom: isListOutdated(supportList, now) ? formatDay(supportList.checkedOn) : null };
}
