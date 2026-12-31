import { eq } from 'drizzle-orm';
import { isProxmoxNode, readAuditCheck, type Audit, type MachineUpdates } from '../../shared';
import type { Database } from '../database/connection';
import { machine, updateState } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import { readMainRoleCode } from '../machines/mainRole';
import type { AccessSettings } from '../ssh/access';
import { findUnappliedReason, readAppliedAt, readWantedUpdates } from './automaticUpdates';
import { findUpdatesProblem } from './findUpdatesProblem';
import { findSystem, isListOutdated, judgeSupport, supportList } from './systemSupport';

/** From this age of the package lists on, their count says nothing. */
const oldestListsMilliseconds = 3 * 86_400_000;

type State = typeof updateState.$inferSelect;

/** A plain date is the same day in every timezone. */
const formatDay = (date: string) =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(date));
const formatOptional = (moment: Date | null) => moment && formatMoment(moment);

const describeFound = (state: State, now: Date): NonNullable<MachineUpdates['found']> => ({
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
  // Against now and not against the look: a machine that does not answer any more gets no fresher lists.
  areListsOld: !state.listsRefreshedAt || now.getTime() - state.listsRefreshedAt.getTime() > oldestListsMilliseconds,
  restartNeeded: state.restartNeeded,
  restartNeededSince: formatOptional(state.restartNeededSince),
  restartReasons: state.restartReasons,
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
  { title: 'Restart it. Fleet is away for a few minutes', text: 'sudo systemctl reboot' },
];
/** `pveupgrade` is the command of Proxmox, which its own panel runs too. */
const proxmoxCommands = [{ title: 'Install the updates on the node', text: 'apt-get update && pveupgrade' }];

/** Everything that the tab Updates of a machine shows. Null for a machine that is gone. */
export function readMachineUpdates(
  database: Database,
  machineId: string,
  settings: AccessSettings & { FLEET_TIMEZONE: string },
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
  return {
    found: state ? describeFound(state, now) : null,
    support: describeSupport(audit, now),
    automatic: problem
      ? null
      : {
          wanted: { isOn, time },
          timezone: settings.FLEET_TIMEZONE,
          notApplied: findUnappliedReason(database, machineId, settings.FLEET_TIMEZONE),
          isOnThere: turnedOn && turnedOn.status === 'known' ? turnedOn.value.turned_on : null,
        },
    problem,
    commands: target.isCentral ? centralCommands : isNode ? proxmoxCommands : [],
  };
}
