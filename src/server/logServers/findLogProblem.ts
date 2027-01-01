import { and, eq, or } from 'drizzle-orm';
import { findSetupExclusion, logRoleCode, mostLogServers, storageRoleCode, type JobType } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, machineRole, role } from '../database/schema';
import { dokploySetupAccess } from '../dokploy/dokployAccess';
import type { AccessSettings } from '../integrations/sealedAccess';
import { isHeldByWorker } from '../jobs/runningJobs';
import { readMainRoleCode } from '../machines/mainRole';
import { isOnTailnet } from '../machines/tailnet';
import { logServerAccess, readLogServers } from './logServers';

// Why a job about logs cannot start, as a sentence for the owner, or null.

const unreadableServers = 'This version of Fleet cannot read its list of log servers. Update Fleet first';
const unreadableTokens =
  "The tokens of the log servers cannot be opened. Fleet's secret key is missing or has changed. See the guide about log servers";
const offTailnet = 'This machine is not on the tailnet, and logs are sent only there';

function findMachineProblem(database: Reader, machineId: string): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return 'This machine no longer exists';
  if (target.isCentral) return 'Fleet never changes the machine that it runs on';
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

const isJobAhead = (database: Reader, type: JobType) =>
  Boolean(
    database
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.type, type), or(eq(job.status, 'queued'), isHeldByWorker(database))))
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
  if (roles.includes(storageRoleCode)) return 'Logs never go to a storage machine, so that both can be rebuilt apart';
  if (!roles.includes(logRoleCode)) return `Give the machine the role ${logRoleCode} first`;
  const servers = readLogServers(database);
  if (!servers) return unreadableServers;
  if (servers.length >= mostLogServers && !servers.some((server) => server.machineId === machineId)) {
    return `There are ${mostLogServers} log servers already. Each has all logs, so another one would only cost space`;
  }
  const tokens = logServerAccess.read(settings).state;
  // New ones would shut out every machine that sends its logs already.
  if (tokens === 'unreadable' || (tokens === 'missing' && servers.length > 0)) return unreadableTokens;
  if (dokploySetupAccess.read(settings).state !== 'set') {
    return 'Dokploy is not connected to Fleet yet. See Settings > Integrations';
  }
  return !isStarted && isJobAhead(database, 'deploy_log_server')
    ? 'Another log server is being installed. Wait until it is ready'
    : null;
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
  if (!servers.some((server) => server.machineId === machineId)) return 'This machine is no log server';
  if (servers.length < mostLogServers)
    return 'Nothing else would take the logs meanwhile. Add the second log server first';
  return !isStarted && isJobAhead(database, 'test_log_servers')
    ? 'A log server is being tested now. Only one may be away at a time'
    : null;
}
