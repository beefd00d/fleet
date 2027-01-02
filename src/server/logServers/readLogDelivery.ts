import { asc, ne } from 'drizzle-orm';
import {
  findSetupExclusion,
  lifecyclesToSetUp,
  logRoleCode,
  mostLogServers,
  readAuditCheck,
  type Audit,
  type LogServer,
} from '../../shared';
import type { Reader } from '../database/connection';
import { machine } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import type { AccessSettings } from '../integrations/sealedAccess';
import { readLogServerState } from '../logs/logSnapshots';
import { listCheckedMachines } from '../machines/checkedMachines';
import { readMainRoleCode } from '../machines/mainRole';
import {
  findDeployProblem,
  findSendingProblem,
  findTestProblem,
  listRoleCodes,
  readLogRoleName,
} from './findLogProblem';
import { describeSpace, readLogSpaceState } from './logSpace';
import { readLogServers } from './logServers';

const hoursPerDay = 24;
const longestHealthMilliseconds = 60 * 60_000;

/** From the last check. `other` sends to another list than the one of Fleet. */
export type SendingState = 'yes' | 'no' | 'other' | 'unknown';

const addressOf = ({ address, port }: LogServer) => `http://${address}:${port}`;

function readDelivery(audit: Audit | undefined) {
  const answer = audit && readAuditCheck(audit, 'services.log_delivery');
  return answer?.status === 'known' ? answer.value : null;
}

export function judgeSending(audit: Audit | undefined, servers: readonly LogServer[]): SendingState {
  if (!audit) return 'unknown';
  const program = readAuditCheck(audit, 'services.vlagent');
  if (program.status === 'absent') return 'no';
  const delivery = readAuditCheck(audit, 'services.log_delivery');
  if (program.status !== 'known' || (delivery.status !== 'known' && delivery.status !== 'absent')) return 'unknown';
  if (!program.value.running || delivery.status === 'absent') return 'no';
  const wanted = servers.map(addressOf).sort().join();
  const actual = delivery.value.servers
    .map(({ address }) => address)
    .sort()
    .join();
  return wanted === actual ? 'yes' : 'other';
}

/** For how many hours an outage of a log server loses nothing, at the rate of the busiest day that a machine has seen. */
function findCoveredHours(audit: Audit | undefined): number | null {
  const delivery = readDelivery(audit);
  const mostPerDay = Math.max(0, ...(delivery?.servers ?? []).map(({ bytes_per_day: perDay }) => perDay ?? 0));
  if (!delivery?.buffer_bytes || mostPerDay === 0) return null;
  return Math.floor((delivery.buffer_bytes / mostPerDay) * hoursPerDay);
}

/** What the last look at the log server found, or null without one in the last hour. */
function readHealth(database: Reader, machineId: string, now: Date) {
  const state = readLogServerState(database, machineId);
  if (!state || now.getTime() - state.savedAt.getTime() > longestHealthMilliseconds) return null;
  const { answersSince, lastAnswerAt, store } = state;
  return {
    silentSince: answersSince === null ? formatMoment(new Date(lastAnswerAt)) : null,
    isRefusing: store !== null && store.refusingSince !== null,
    hasLaterDays: store?.hasLaterDays ?? false,
    isReadOnly: store?.isReadOnly ?? false,
    linesAhead: store?.linesAhead ?? 0,
    discardedLines: store?.discardedLines ?? 0,
  };
}

/** Machines for logs that Fleet has not set up, by name. */
const listNotSetUp = (database: Reader, checked: ReadonlySet<string>) =>
  database
    .select({ id: machine.id, name: machine.name, kind: machine.kind, lifecycle: machine.lifecycle })
    .from(machine)
    .where(ne(machine.lifecycle, 'retired'))
    .orderBy(asc(machine.name))
    .all()
    .flatMap(({ id, name, kind, lifecycle }) =>
      // Only a discovered machine that nobody has added yet has no name.
      name !== null &&
      !checked.has(id) &&
      listRoleCodes(database, id).includes(logRoleCode) &&
      findSetupExclusion(kind, readMainRoleCode(database, id)) === null
        ? [{ id, name, canSetUp: lifecyclesToSetUp.includes(lifecycle) }]
        : [],
    );

/** What the page shows about the way of the logs. Only from the database, so it never waits for a log server. */
export function readLogDelivery(database: Reader, settings: AccessSettings, now = new Date()) {
  const servers = readLogServers(database);
  const names = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .orderBy(asc(machine.name))
      .all()
      .map(({ id, name }) => [id, name ?? 'A machine without a name']),
  );
  const nameOf = (id: string) => names.get(id) ?? 'A machine that no longer exists';
  const { servers: usages } = readLogSpaceState(database);
  const machines = listCheckedMachines(database)
    .map(({ id, isCentral }) => {
      const audit = readSavedAudit(database, id)?.audit;
      return {
        id,
        name: nameOf(id),
        isCentral,
        sends: judgeSending(audit, servers ?? []),
        /** Why Fleet cannot set it up with a job, or null. */
        problem: findSendingProblem(database, id, settings),
        coveredHours: findCoveredHours(audit),
      };
    })
    .toSorted((first, second) => first.name.localeCompare(second.name));
  const covered = machines.map(({ coveredHours }) => coveredHours).filter((hours) => hours !== null);
  return {
    isReadable: servers !== null,
    mostServers: mostLogServers,
    roleName: readLogRoleName(database),
    servers: (servers ?? []).map(({ machineId, address }) => {
      const usage = usages.find((one) => one.machineId === machineId);
      const health = readHealth(database, machineId, now);
      return {
        machineId,
        name: nameOf(machineId),
        address,
        space: usage ? describeSpace(usage) : null,
        isReadOnly: health ? health.isReadOnly : (usage?.isReadOnly ?? false),
        health,
        testProblem: findTestProblem(database, machineId, settings),
        installProblem: findDeployProblem(database, machineId, settings),
      };
    }),
    candidates: machines
      .filter(({ id }) => !(servers ?? []).some(({ machineId }) => machineId === id))
      .filter(({ id, isCentral }) => !isCentral && listRoleCodes(database, id).includes(logRoleCode))
      .map(({ id, name }) => ({ id, name, problem: findDeployProblem(database, id, settings) })),
    notSetUp: listNotSetUp(database, new Set(machines.map(({ id }) => id))),
    machines: machines.map(({ id, name, isCentral, sends, problem }) => ({ id, name, isCentral, sends, problem })),
    /** Of the machine with the least. */
    coveredHours: covered.length > 0 ? Math.min(...covered) : null,
  };
}
export type LogDelivery = ReturnType<typeof readLogDelivery>;
