import { eq } from 'drizzle-orm';
import { isProxmoxNode, readAuditCheck, type Audit, type MachineUpdates } from '../../shared';
import type { Database } from '../database/connection';
import { machine, updateState } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import { readMainRoleCode } from '../machines/mainRole';
import { readSchedule } from '../schedules/schedules';
import type { AccessSettings } from '../ssh/access';
import { getTimezone, readOffsetMinutes } from '../timezone';
import { readTrueNasReading } from '../trueNas/trueNasReading';
import { findUnappliedReason, readAppliedAt, readWantedUpdates } from './automaticUpdates';
import { findUpdatesProblem } from './findUpdatesProblem';
import { formatDay } from './formatDay';
import { findSystem, isListOutdated, judgeSupport, supportList } from './systemSupport';
import { describeTrueNasUpdates } from './trueNasUpdates';
import { areListsOld } from './updateUrgency';

type State = typeof updateState.$inferSelect;

const formatOptional = (moment: Date | null) => moment && formatMoment(moment);

const describeFound = (state: State, now: Date, hasRestartWindow: boolean): NonNullable<MachineUpdates['found']> => ({
  checkedAt: formatMoment(state.checkedAt),
  securityCount: state.securityCount,
  otherCount: state.otherCount,
  packages: state.packages
    .toSorted(
      (first, second) =>
        Number(second.isSecurity) - Number(first.isSecurity) || first.firstSeenAt.localeCompare(second.firstSeenAt),
    )
    .map(({ firstSeenAt, ...entry }) => ({ ...entry, waitsSince: formatMoment(new Date(firstSeenAt)) })),
  listsRefreshedAt: formatOptional(state.listsRefreshedAt),
  areListsOld: areListsOld(state, now),
  restartNeeded: state.restartNeeded,
  restartNeededSince: formatOptional(state.restartNeededSince),
  restartReasons: state.restartReasons,
  hasRestartWindow,
  lastAutoRunAt: formatOptional(state.lastAutoRunAt),
  lastAutoSuccessAt: formatOptional(state.lastAutoSuccessAt),
  hasAutoRunFailed: state.lastAutoResult === 'failed',
  newRelease: state.newRelease,
  heldPackages: state.heldPackages ?? [],
  paidPlanCount: state.paidPlanCount,
});

function describeSupport(audit: Audit | undefined, now: Date): MachineUpdates['support'] {
  const system = audit ? findSystem(audit) : null;
  const named = audit && readAuditCheck(audit, 'system.operating_system');
  return {
    state: judgeSupport(system?.supportEnds ?? null, now),
    endsOn: system?.supportEnds ? formatDay(system.supportEnds) : null,
    systemName: system?.name ?? (named?.status === 'known' ? named.value.name : null),
    source: system?.source ?? null,
    outdatedSince: isListOutdated(supportList, now) ? formatDay(supportList.checkedOn) : null,
  };
}

const centralCommands = [
  { title: 'Install the security updates', text: 'sudo apt-get update && sudo unattended-upgrade --verbose' },
  { title: 'Install all updates', text: 'sudo apt-get update && sudo apt-get upgrade --with-new-pkgs' },
  {
    title: 'Before a restart, check whether it would open SSH. Continue only if this says "closed"',
    text: 'sudo fleet-audit --ssh-after-start',
  },
  { title: 'Restart it. Fleet is unavailable for a few minutes', text: 'sudo systemctl reboot' },
];
/** `pveupgrade` is the command of Proxmox, which its own panel runs too. */
const proxmoxCommands = [{ title: 'Install the updates on the node', text: 'apt-get update && pveupgrade' }];

/** Everything that the tab Updates of a machine shows. Null for a machine that is gone. */
export function readMachineUpdates(
  database: Database,
  machineId: string,
  settings: AccessSettings,
  now = new Date(),
): MachineUpdates | null {
  const target = database.select({ isCentral: machine.isCentral }).from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return null;
  const state = database.select().from(updateState).where(eq(updateState.machineId, machineId)).get();
  const { audit, seenAt } = readSavedAudit(database, machineId) ?? {};
  const isNode = isProxmoxNode(readMainRoleCode(database, machineId));
  const problem = findUpdatesProblem(database, machineId, settings);
  const appliedAt = readAppliedAt(database, machineId);
  // An audit from before the last change says nothing about it.
  const isAuditNewer = seenAt && (!appliedAt || seenAt > appliedAt);
  const turnedOn = audit && isAuditNewer && readAuditCheck(audit, 'services.automatic_updates');
  const { isOn, time } = readWantedUpdates(database, machineId);
  const hasRestartWindow = problem === null && readSchedule(database, 'restart_window', machineId).enabled;
  return {
    found: state ? describeFound(state, now, hasRestartWindow) : null,
    support: describeSupport(audit, now),
    automatic: problem
      ? null
      : {
          wanted: { isOn, time },
          timezone: getTimezone(),
          offsetMinutes: readOffsetMinutes(now),
          notApplied: findUnappliedReason(database, machineId),
          isOnThere: turnedOn && turnedOn.status === 'known' ? turnedOn.value.turned_on : null,
        },
    trueNas: describeTrueNasUpdates(readTrueNasReading(database, machineId, now)),
    problem,
    commands: target.isCentral ? centralCommands : isNode ? proxmoxCommands : [],
  };
}
