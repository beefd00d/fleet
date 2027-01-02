import { and, eq, inArray, or } from 'drizzle-orm';
import { findSetupExclusion, logRoleCode, mostLogServers, storageRoleCode } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, machineRole, role } from '../database/schema';
import type { AccessSettings } from '../integrations/sealedAccess';
import { isHeldByWorker } from '../jobs/runningJobs';
import { readMainRoleCode } from '../machines/mainRole';
import { isOnTailnet } from '../machines/tailnet';
import { logServerAccess, readLogServers } from './logServers';

// Why a job about logs cannot start, as a sentence for the owner, or null.

const unreadableServers = 'This version of Fleet cannot read its list of log servers. Update Fleet first';
const unreadableTokens =
  "The log server tokens cannot be decrypted. Fleet's secret key is missing or has changed. See the guide about log servers";
const logServerAtWork = 'A log server is being installed or tested now. Only one may be down at a time';
const offTailnet = 'This machine is not on the tailnet, and logs are sent only over the tailnet';

function findMachineProblem(database: Reader, machineId: string): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return 'This machine no longer exists';
  if (target.isCentral) return 'Fleet never changes the Fleet host';
  const exclusion = findSetupExclusion(target.kind, readMainRoleCode(database, machineId));
  if (exclusion) return exclusion;
  if (target.lifecycle !== 'active' || target.manageLevel !== 'manage') return 'Set the machine up first';
  return isOnTailnet(database, machineId) ? null : offTailnet;
}

/** The main role and the additional ones. */
export const listRoleCodes = (database: Reader, machineId: string): string[] => [
  ...[readMainRoleCode(database, machineId)].filter((code) => code !== null),
  ...database
    .select({ code: role.code })
    .from(machineRole)
    .innerJoin(role, eq(machineRole.roleId, role.id))
    .where(eq(machineRole.machineId, machineId))
    .all()
    .map(({ code }) => code),
];

/** As the owner sees it in the forms, where roles can be renamed. */
export const readLogRoleName = (database: Reader): string =>
  database.select({ name: role.name }).from(role).where(eq(role.code, logRoleCode)).get()?.name ?? logRoleCode;

/** Only one log server may be away at a time, because TrueNAS waits for none. */
const isLogServerAtWork = (database: Reader) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          inArray(job.type, ['deploy_log_server', 'test_log_servers']),
          or(eq(job.status, 'queued'), isHeldByWorker(database)),
        ),
      )
      .get(),
  );

export function findSendingProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const problem = findMachineProblem(database, machineId);
  if (problem) return problem;
  const servers = readLogServers(database);
  if (!servers) return unreadableServers;
  if (servers.length === 0) return 'There is no log server yet';
  return logServerAccess.read(settings).state === 'set' ? null : unreadableTokens;
}

/** `isStarted` is for the job itself, which would find itself otherwise. */
export function findDeployProblem(
  database: Reader,
  machineId: string,
  settings: AccessSettings,
  { isStarted = false } = {},
): string | null {
  const problem = findMachineProblem(database, machineId);
  if (problem) return problem;
  const roles = listRoleCodes(database, machineId);
  if (roles.includes(storageRoleCode))
    return 'Logs never go to a storage machine, so that each can be rebuilt without the other';
  if (!roles.includes(logRoleCode)) return `Give the machine the role ${readLogRoleName(database)} first`;
  const servers = readLogServers(database);
  if (!servers) return unreadableServers;
  if (servers.length >= mostLogServers && !servers.some((server) => server.machineId === machineId)) {
    return `There are ${mostLogServers} log servers already. Each has all logs, so another one would only use more space`;
  }
  // Without the file the job makes new ones, which is how the owner replaces them. Machines with the old one wait and lose nothing.
  if (logServerAccess.read(settings).state === 'unreadable') return unreadableTokens;
  return !isStarted && isLogServerAtWork(database) ? logServerAtWork : null;
}

export function findTestProblem(
  database: Reader,
  machineId: string,
  settings: AccessSettings,
  { isStarted = false } = {},
): string | null {
  const problem = findSendingProblem(database, machineId, settings);
  if (problem) return problem;
  const servers = readLogServers(database) ?? [];
  if (!servers.some((server) => server.machineId === machineId)) return 'This machine is not a log server';
  if (servers.length < mostLogServers)
    return 'No other log server would accept the logs meanwhile. Add the second log server first';
  return !isStarted && isLogServerAtWork(database) ? logServerAtWork : null;
}
