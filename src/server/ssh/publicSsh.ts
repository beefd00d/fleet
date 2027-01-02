import { and, eq } from 'drizzle-orm';
import {
  addressFamilyLabels,
  defaultSshPort,
  findSetupExclusion,
  fleetSshPort,
  isProxmoxNode,
  isServer,
  isTrueNas,
  listPorts,
  type FirstLogin,
  type PublicSsh,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, machineAddress, role } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { isJobRunning } from '../jobs/runningJobs';
import { findHomeNetwork, unknownHomeNetworkProblem } from '../machines/homeNetwork';
import { readMainRoleCode } from '../machines/mainRole';
import { readCentralDetection } from '../setup/centralFacts';
import { findWayIn, listAccess, rootUser, type Access } from './access';
import { readSilentAddresses } from './publicSshHistory';
import { stopProgramsCommand, turnLingeringOnCommand, turnOffCommand, turnOnCommand } from './userCommands';
import {
  describeRefusals,
  explainOpenings,
  findOpenings,
  listPublicAddresses,
  readLastAnswers,
  readLockdownState,
  type DetectedLockdown,
  type LockdownState,
} from './lockdownState';

interface Settings {
  FLEET_ADMIN_USER?: string | undefined;
}

/**
 * The login over the tailnet that stays when public SSH is closed: as the admin user, on Fleet's port, with its key. Whatever
 * became of it the last time, because closing SSH proves it anew.
 */
export function findTailnetAccess(
  database: Reader,
  machineId: string,
  adminUser: string | undefined,
): Access | undefined {
  // A machine that joined again has a new address, and the login on the old one is still in the list.
  const currentHosts = database
    .select({ host: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .all()
    .map(({ host }) => host);
  const ways = listAccess(database, machineId).filter(
    ({ host, port, username, method }) =>
      username === adminUser && port === fleetSshPort && method === 'fleet_key' && currentHosts.includes(host),
  );
  return ways.find(({ status }) => status === 'working') ?? ways[0];
}

/** Why Fleet cannot close public SSH on a machine, or null. */
export function findLockdownProblem(database: Reader, machineId: string, settings: Settings): string | null {
  const found = database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();
  if (!found) return 'This machine no longer exists';
  const { target, mainRoleCode } = found;
  if (target.isCentral) {
    return 'This is the Fleet host, and Fleet would cut itself off partway. Close it from your workstation instead';
  }
  // UFW would cut off the guests.
  if (isProxmoxNode(mainRoleCode))
    return 'The setup of a Proxmox node closes SSH to the internet itself. Run it again from the Jobs tab';
  if (isTrueNas(mainRoleCode)) return 'Fleet only monitors a TrueNAS system, and does not manage SSH on it';
  if (!isServer(target.kind)) return 'Fleet does not manage SSH on this kind of machine';
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (!findTailnetAccess(database, machineId, settings.FLEET_ADMIN_USER)) {
    return (
      'Fleet has never logged in to this machine over Tailscale, so public SSH is the only way in. Run its setup again ' +
      'from the Jobs tab once Tailscale is connected to Fleet'
    );
  }
  if (target.hosting === 'home' && !findHomeNetwork(database, machineId)) return unknownHomeNetworkProblem;
  return null;
}

/** Why SSH cannot be closed with only this home network left open, or null. Null is for a machine that is not at home. */
export function findHomeNetworkProblem(database: Reader, machineId: string, seenNetwork: string | null): string | null {
  const network = findHomeNetwork(database, machineId)?.network ?? null;
  if (network === seenNetwork) return null;
  return (
    `The home network of this machine is now ${network ?? 'unknown'}, not the one you confirmed` +
    `${seenNetwork ? ` (${seenNetwork})` : ''}. Close public SSH again from the machine's page`
  );
}

/** The users that setups started with. Root is not among them: the setup closes it, and its password is a way in at the console. */
export const listFirstLogins = (database: Reader, machineId: string, adminUser: string | undefined): string[] => [
  ...new Set(
    listAccess(database, machineId)
      .map(({ username }) => username)
      .filter((username) => username !== rootUser && username !== adminUser),
  ),
];

function describeFirstLogin(
  database: Reader,
  target: { machineId: string; username: string },
  settings: Settings,
): FirstLogin {
  const { username } = target;
  const problem = findFirstLoginProblem(database, target, settings);
  const commands = {
    turnOff: turnOffCommand(username),
    stopPrograms: stopProgramsCommand(username),
    turnOn: turnOnCommand(username),
    turnLingeringOn: turnLingeringOnCommand(username),
  };
  return { username, problem, commands: problem ? null : commands };
}

/** Why a user cannot be turned off, or null. The worker proves its own login once more before it changes anything. */
export function findFirstLoginProblem(
  database: Reader,
  { machineId, username }: { machineId: string; username: string },
  { FLEET_ADMIN_USER: adminUser }: Settings,
): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return 'This machine no longer exists';
  if (target.isCentral)
    return 'This is the Fleet host, which Fleet never changes. Use the command that install.sh showed';
  const mainRoleCode = readMainRoleCode(database, machineId);
  if (isProxmoxNode(mainRoleCode)) return 'Fleet does not turn off users of a Proxmox node';
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (!adminUser || username === adminUser || username === rootUser) {
    return `${username} is not turned off, because you and Fleet need it to get in`;
  }
  if (!listFirstLogins(database, machineId, adminUser).includes(username)) {
    return `${username} is already turned off, or no setup has used it`;
  }
  const wayIn = findWayIn(database, machineId, adminUser);
  if (wayIn?.username !== adminUser || wayIn.port !== fleetSshPort || wayIn.status !== 'working') {
    return `Fleet cannot log in as ${adminUser} at the moment, so ${username} could be the only way in`;
  }
  return null;
}

/**
 * What this machine says about itself now. The installer can give its SSH server another port, and a lockdown leaves only
 * that one in the settings.
 */
function describeCentralLockdown({ isLockedDown, since, configuredPorts, ...evidence }: DetectedLockdown) {
  const state: LockdownState = {
    isLockedDown,
    since,
    closedAddresses: [],
    unprovenAddresses: [],
    openPorts: [],
    refusedPorts: [],
    silentAt: null,
    unexpectedPorts: [],
    openings: [],
    portsAfterRestart: [],
    isRestartChecked: false,
    publicPorts: [],
    failure: null,
    mayHaveChanged: true,
    hasCheckFinished: true,
  };
  if (!isLockedDown) return state;
  const found = findOpenings(evidence, 'provider', configuredPorts.length === 1 ? configuredPorts : undefined);
  return found && { ...state, ...found };
}

const describeAddresses = (addresses: ReturnType<typeof listPublicAddresses>) =>
  addresses.map(({ address, family }) => `${addressFamilyLabels[family]} (${address})`).join(' and ');

/** What checks from outside found silent after the lockdown. What was silent before it says nothing about it, and neither does any silence without its date. */
const readSilentSince = (database: Reader, machineId: string, since: string | null) =>
  new Map([...readSilentAddresses(database, machineId)].filter(([, at]) => since !== null && at > new Date(since)));

const openedAgainReasons =
  'The machine may have undone its last change by itself, because the change was not confirmed in time. Otherwise, someone opened SSH on ' +
  'the machine, such as with fleet-restore-ssh or "ufw disable", or a rule that Fleet did not find lets the internet in.';
const closeAgainAdvice = '"Close public SSH" closes it again, or says what prevents it.';

type DescribedState = Pick<PublicSsh, 'state' | 'openPorts' | 'finding'>;

function describeState(
  database: Reader,
  target: typeof machine.$inferSelect,
  lockdown: (LockdownState & { seenAt: Date }) | null,
  canClose: boolean,
): DescribedState {
  const { isCentral, hosting } = target;
  if (!lockdown) {
    const finding = isCentral
      ? 'The last check of this machine did not show which ports SSH listens on and which firewall rules let it in. If the ' +
        'machine was set up by an older version, run install.sh again.'
      : null;
    return { state: 'unknown', openPorts: [], finding };
  }
  if (!lockdown.isLockedDown) return { state: 'open', openPorts: [defaultSshPort, fleetSshPort], finding: null };
  const { openPorts, refusedPorts, closedAddresses, unprovenAddresses, hasCheckFinished, failure } = lockdown;
  const problem = explainOpenings(lockdown);
  if (openPorts.length > 0 && lockdown.silentAt !== null) {
    return {
      state: 'unknown',
      openPorts: [],
      finding:
        `SSH was open to the internet on ${listPorts(openPorts)}. The last check from outside, at ${formatMoment(new Date(lockdown.silentAt))}, got no ` +
        'response there. Fleet could not check the machine itself at that time, and a missing response can have other causes, so it does not know whether SSH is closed.' +
        (problem ? ` At the last check of the machine itself: ${problem}` : ''),
    };
  }
  if (openPorts.length > 0) {
    // Without its button the page says why Fleet cannot close SSH.
    const openedAgain = canClose ? `${openedAgainReasons} ${closeAgainAdvice}` : openedAgainReasons;
    return {
      state: 'open',
      openPorts,
      // After a check that did not end, Fleet knows whether the machine was ever locked down only when the machine has said so.
      finding:
        failure && !lockdown.since
          ? `SSH was open at the last check that got a response. ${problem ?? `The last check did not finish. ${failure}`}`
          : `The machine was locked down, but SSH responds from outside. ${problem ?? openedAgain}`,
    };
  }
  if (problem)
    return { state: 'unknown', openPorts, finding: `The machine is locked down, but that is not enough. ${problem}` };
  if (failure) {
    const finding = `The last check did not show that SSH is closed. ${failure}`;
    return { state: 'unknown', openPorts, finding };
  }
  if (refusedPorts.length > 0) {
    const refused = `The machine is locked down, but there was still a response on the SSH ports from outside. ${describeRefusals(refusedPorts)}`;
    const finding = lockdown.silentAt
      ? `${refused} The last check from outside, at ${formatMoment(new Date(lockdown.silentAt))}, no longer got a response. The next check that can log in will show whether SSH is closed.`
      : refused;
    return { state: 'unknown', openPorts, finding };
  }
  const reasons: string[] = [];
  if (!hasCheckFinished) {
    reasons.push('No check has finished since the last change or problem. If a job failed, it says why.');
  }
  const addresses = listPublicAddresses(database, target);
  const silentAt = readSilentSince(database, target.id, lockdown.since);
  const readLastAnswer = readLastAnswers(database, target.id);
  const hasAnswered = (host: string) =>
    [defaultSshPort, fleetSshPort].every((port) => readLastAnswer({ host, port }) !== null);
  // Silence that a check found after the lockdown proves as much as that of the job.
  const isSeen = ({ address }: { address: string }) =>
    closedAddresses.includes(address) || (silentAt.has(address) && hasAnswered(address));
  const unproven = addresses.filter(({ address }) => unprovenAddresses.includes(address));
  const unseen = addresses.filter((one) => !isSeen(one) && !unproven.includes(one) && !silentAt.has(one.address));
  const silent = addresses.filter((one) => !isSeen(one) && !unproven.includes(one) && silentAt.has(one.address));
  if (isCentral && silentAt.size === 0) {
    reasons.push('Fleet cannot check the Fleet host from outside.');
  } else if (unseen.length + unproven.length + silent.length > 0) {
    const seen = addresses.filter(isSeen);
    const families = [
      ...new Set([...unseen, ...unproven, ...silent].map(({ family }) => addressFamilyLabels[family])),
    ].join(' and ');
    if (seen.length > 0)
      reasons.push(`From outside, Fleet has confirmed that it is closed over ${describeAddresses(seen)}.`);
    if (unseen.length > 0) reasons.push(`It has not been checked from outside over ${describeAddresses(unseen)}.`);
    for (const one of silent) {
      reasons.push(
        `The check from outside at ${formatMoment(silentAt.get(one.address) ?? lockdown.seenAt)} got no response from SSH over ` +
          `${describeAddresses([one])}. There is no earlier response from every port of SSH there, so this alone does not ` +
          'show that SSH is closed.',
      );
    }
    if (unproven.length > 0) {
      reasons.push(
        `Fleet's connections to ${describeAddresses(unproven)} get no response, but there is no earlier response from every port ` +
          'of SSH there either. So this does not show that SSH is closed: the network of the Fleet host can be the ' +
          'cause, or SSH was closed there before Fleet first checked.',
      );
    }
    reasons.push(`To be sure, try it from another computer that has ${families}.`);
  } else if (addresses.length === 0) {
    reasons.push(
      hosting === 'home'
        ? 'Fleet has not checked from outside: at home, the public IPv4 address belongs to the router, and Fleet knows no other one.'
        : 'Fleet does not know a public address of this machine, so it has not checked from outside.',
    );
  }
  const state = reasons.length === 0 ? 'closed' : 'closed_unseen';
  reasons.push(
    lockdown.isRestartChecked
      ? 'When the machine was last checked, SSH listened on no other port, none was set up for the next restart, and no rule ' +
          'of the firewall, loaded or saved, let in connections from the internet.'
      : 'When the machine was last checked, SSH listened on no other port, and no loaded firewall rule let in connections from the ' +
          'internet. What a restart would load was not checked.',
  );
  return { state, openPorts, finding: reasons.join(' ') };
}

export function readPublicSsh(
  database: Database,
  machineId: string,
  settings: Settings & { FLEET_AUDIT_DIRECTORY?: string | undefined },
): PublicSsh | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  // The setup of a node closes SSH with Proxmox's own firewall, and has its own way back.
  if (!target) return null;
  const mainRoleCode = readMainRoleCode(database, machineId);
  if (isProxmoxNode(mainRoleCode) || findSetupExclusion(target.kind, mainRoleCode)) return null;
  const { isCentral, name } = target;
  const isActive = target.lifecycle === 'active';
  const adminUser = settings.FLEET_ADMIN_USER;
  // The saved answer about this machine can be a day old, and the file an hour.
  const central = isCentral ? readCentralDetection(settings.FLEET_AUDIT_DIRECTORY) : null;
  const seenByCentral = central?.detection.lockdown ? describeCentralLockdown(central.detection.lockdown) : null;
  const readNow = seenByCentral && central ? { ...seenByCentral, seenAt: central.seenAt } : null;
  const lockdown = central?.detection.lockdown ? readNow : readLockdownState(database, machineId);
  if (!isActive && !lockdown) return null;
  const lockdownProblem = findLockdownProblem(database, machineId, settings);
  const described = describeState(database, target, lockdown, lockdownProblem === null);
  return {
    ...described,
    closedSince:
      described.state.startsWith('closed') && lockdown?.since ? formatMoment(new Date(lockdown.since)) : null,
    checkedAt: lockdown ? formatMoment(lockdown.seenAt) : null,
    problem:
      isCentral && isJobRunning(database)
        ? 'A job is running, and the restart would interrupt it. Wait until it has finished'
        : lockdownProblem,
    command: isCentral && name ? `./bootstrap/install.sh --lockdown ${name}` : null,
    adminUser: adminUser ?? null,
    homeNetwork: findHomeNetwork(database, machineId),
    firstLogins:
      isActive && !isCentral
        ? listFirstLogins(database, machineId, adminUser).map((username) =>
            describeFirstLogin(database, { machineId, username }, settings),
          )
        : [],
  };
}
