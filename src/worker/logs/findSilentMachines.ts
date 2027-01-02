import { eq, inArray } from 'drizzle-orm';
import { endChecks } from '../../server/checks/endChecks';
import { isSilenceId } from '../../server/checks/judges/logs';
import type { LogLook, OwnLogServer } from '../../server/checks/observation';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import type { Database, Reader, Transaction } from '../../server/database/connection';
import { checkResult, machine } from '../../server/database/schema';
import { formatMoment } from '../../server/formatMoment';
import { hasJobWorkedSince, readSavedAudit } from '../../server/detection/savedAudit';
import { readJournalIds, type JournalId } from '../../server/logs/journalIds';
import {
  hasMachine,
  readLastAbsence,
  readLogServerState,
  saveAbsence,
  saveLogServerState,
  type LogServerState,
} from '../../server/logs/logSnapshots';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { readMonitoring } from '../../server/machines/monitoring';
import { readOldestAcceptable } from '../../server/schedules/schedules';
import type { WorkerSettings } from '../../server/settings';
import { logSilenceCheckKey, readAuditCheck, silentMinutes, unsteadyMinutes } from '../../shared';
import type { FleetTask } from '../tasks/task';
import { openLogServers, readServerLines, type ServerLines } from './askLogServers';
import { checkFleetHostAgain } from './checkFleetHostAgain';
import { judgeStore, readStore, type StoreReading } from './readStore';

const silentMilliseconds = silentMinutes * 60_000;
const unsteadyMilliseconds = unsteadyMinutes * 60_000;

const listResults = (database: Reader) =>
  database
    .select({ machineId: checkResult.machineId, differences: checkResult.differences })
    .from(checkResult)
    .where(eq(checkResult.checkKey, logSilenceCheckKey))
    .all();

/** Whether the program that sends logs is set up on the machine, as far as Fleet knows. */
function isSetToSend(database: Reader, machineId: string): boolean {
  const audit = readSavedAudit(database, machineId)?.audit;
  const answer = audit && readAuditCheck(audit, 'services.vlagent');
  return answer?.status === 'known' && (answer.value.running || answer.value.starts_at_boot);
}

type ServerLook = ServerLines & { store: StoreReading | null };

interface FoundServer {
  look: ServerLook;
  name: string;
  state: LogServerState;
}

/** Of two looks, when none was missed. */
const findLongestPause = (database: Reader) =>
  Math.max(silentMilliseconds, readOldestAcceptable(database, 'log_silence') ?? 0);

const isWithin = (milliseconds: number, moment: string | null, now: Date) =>
  moment !== null && now.getTime() - Date.parse(moment) < milliseconds;

/** With a schedule of hours, a few failures far apart are no trouble. */
const fewestFailures = 3;
const isLong = (trouble: LogServerState['trouble']): trouble is NonNullable<LogServerState['trouble']> =>
  trouble !== null &&
  trouble.failures >= fewestFailures &&
  Date.parse(trouble.until) - Date.parse(trouble.since) >= unsteadyMilliseconds;

/** After that, nobody knows whether it is still the same log server. */
const longestGap = 24 * 60 * 60_000;

/** A failure long after the one before begins a new trouble. One that the owner was told about goes on while nobody saw the server respond. */
function followTrouble(
  before: ReturnType<typeof readLogServerState>,
  hasFailed: boolean,
  { now, calm }: { now: Date; calm: number },
) {
  const trouble = before?.trouble ?? null;
  const isSame =
    isWithin(calm, trouble?.until ?? null, now) ||
    (hasFailed &&
      before?.answersSince === null &&
      now.getTime() - before.savedAt.getTime() < longestGap &&
      isLong(trouble));
  const current = isSame ? trouble : null;
  if (!hasFailed) return current;
  return {
    since: current?.since ?? now.toISOString(),
    until: now.toISOString(),
    failures: (current?.failures ?? 0) + 1,
  };
}

/** So long nothing may go wrong before a finding about a log server ends. */
const findCalm = (database: Reader) => Math.max(unsteadyMilliseconds, 2 * findLongestPause(database));

/** Saves for each server whether it answered, and what its store does. */
const noteAnswers = (database: Database, looks: readonly ServerLook[], now: Date): FoundServer[] =>
  database.transaction(
    (transaction) => {
      const longestPause = findLongestPause(transaction);
      const calm = findCalm(transaction);
      const names = new Map(
        transaction
          .select({ id: machine.id, name: machine.name })
          .from(machine)
          .where(
            inArray(
              machine.id,
              looks.map(({ server }) => server.machineId),
            ),
          )
          .all()
          .map(({ id, name }) => [id, name]),
      );
      return looks.map((look) => {
        const { machineId, address } = look.server;
        const before = readLogServerState(transaction, machineId);
        const at = now.toISOString();
        // Nobody knows how it answered while Fleet did not ask, as when Fleet was off or the server was not in the list.
        const isAskedOften = before && now.getTime() - before.savedAt.getTime() <= longestPause;
        const hasFailed = 'problem' in look;
        const store = before?.store ?? null;
        const answersSince = hasFailed ? null : (isAskedOften && before.answersSince) || at;
        const trouble = followTrouble(before, hasFailed, { now, calm });
        const isSameTrouble = before?.answersSince === null && before.trouble?.since === trouble?.since;
        const state: LogServerState = {
          lastAnswerAt: hasFailed && before && (isAskedOften || isSameTrouble) ? before.lastAnswerAt : at,
          answersSince,
          trouble,
          store: look.store ? judgeStore(look.store, store, { now, answersSince: answersSince ?? at }) : store,
        };
        // The owner can have deleted the machine and left its server in the list.
        if (hasMachine(transaction, machineId)) saveLogServerState(transaction, machineId, state);
        return { look, name: names.get(machineId) ?? address, state };
      });
    },
    { behavior: 'immediate' },
  );

interface Round {
  servers: readonly FoundServer[];
  ids: ReadonlyMap<string, JournalId>;
  /** Those with an open finding about their own lines. */
  silentBefore: ReadonlySet<string>;
  /** Those with a result about their own lines or their log server. */
  judgedBefore: ReadonlySet<string>;
  now: Date;
  calm: number;
}

/** Why the silence of this machine says nothing, or null. */
function findExcuse(transaction: Transaction, machineId: string, { ids, now }: Round): string | null {
  const id = ids.get(machineId);
  if (id && 'problem' in id) return id.problem;
  const { isDown, status } = readMonitoring(transaction, { machineId, now }).get(machineId) ?? {};
  if (isDown || status === 'offline') {
    saveAbsence(transaction, machineId, now);
    return 'The machine is offline, so it sends nothing';
  }
  // It sends first what waited, so the newest lines come last.
  const awayAt = readLastAbsence(transaction, machineId);
  if (awayAt && now.getTime() - Date.parse(awayAt) <= findLongestPause(transaction)) {
    return 'The machine was offline a short time ago';
  }
  const since = new Date(now.getTime() - silentMilliseconds);
  return hasJobWorkedSince(transaction, machineId, since) ? 'A job has just worked on the machine' : null;
}

/** Why this server is no witness now of what did not arrive, or null. It takes nothing from what the other one says. */
function findServerExcuse({ look, name, state }: FoundServer, now: Date): string | null {
  if ('problem' in look)
    return `The log server ${name} has not responded since ${formatMoment(new Date(state.lastAnswerAt))}`;
  // It gets first what waited for it, so the newest lines come last.
  if (state.answersSince !== null && isWithin(silentMilliseconds, state.answersSince, now))
    return `The log server ${name} has responded only since ${formatMoment(new Date(state.answersSince))}. Fleet needs ${silentMinutes} minutes of responses to tell whether a machine is silent`;
  const isStoring =
    !state.store || (state.store.storesSince && !isWithin(silentMilliseconds, state.store.storesSince, now));
  return !isStoring
    ? `The log server ${name} does not store new lines, or has done so again for less than ${silentMinutes} minutes`
    : null;
}

function describeOwnServer({ look, state }: FoundServer, { now, calm }: Round): OwnLogServer {
  const { trouble } = state;
  return {
    silentSince: state.answersSince === null ? state.lastAnswerAt : null,
    unsteadySince: isLong(trouble) ? trouble.since : null,
    store: look.store && state.store,
    wasRefusingLately: isWithin(calm, state.store?.refusedAt ?? null, now),
    wasFullLately: isWithin(calm, state.store?.fullAt ?? null, now),
  };
}

/** Null when the machine neither sends logs nor is a log server. */
function lookAt(transaction: Transaction, machineId: string, round: Round): LogLook | null {
  const { servers, ids, silentBefore, judgedBefore, now } = round;
  const id = ids.get(machineId);
  const journalId = id && 'id' in id ? id.id : undefined;
  const places = servers.map((server) => ({
    machineId: server.look.server.machineId,
    name: server.name,
    lastLineAt: ('lines' in server.look && journalId && server.look.lines.get(journalId)?.last) || null,
    notChecked: findServerExcuse(server, now),
  }));
  const counts = servers.flatMap(({ look: { store } }) =>
    store && journalId ? [store.linesAheadOf.get(journalId) ?? 0] : [],
  );
  const linesAhead = counts.length > 0 ? Math.max(...counts) : null;
  const own = servers.find(({ look }) => look.server.machineId === machineId);
  const ownServer = own ? describeOwnServer(own, round) : null;
  const isSending =
    places.some(({ lastLineAt }) => lastLineAt !== null) ||
    Boolean(linesAhead) ||
    isSetToSend(transaction, machineId) ||
    // Also when the program is turned off: a finding ends with a line, or when the owner says that it is expected.
    silentBefore.has(machineId) ||
    // Nobody can say now whether it has lines.
    (judgedBefore.has(machineId) && places.every(({ notChecked }) => notChecked !== null));
  if (!isSending) return ownServer && { servers: [], notChecked: null, linesAhead, ownServer };
  return { servers: places, notChecked: findExcuse(transaction, machineId, round), linesAhead, ownServer };
}

const judge = (database: Database, settings: WorkerSettings, machineId: string, round: Round) =>
  database.transaction(
    (transaction) => {
      const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!target) return;
      const logs = lookAt(transaction, machineId, round);
      const subject = readSubject(transaction, settings, {
        machine: target,
        audit: { problem: 'This is only a question to the log servers' },
        outside: { answers: [], problems: [], notChecked: [] },
        ...(logs && { logs }),
        now: round.now,
      });
      saveResults(transaction, subject, { keys: [logSilenceCheckKey] });
    },
    { behavior: 'immediate' },
  );

/** Finds the machines whose lines stopped arriving, on each log server by itself, and the log servers that fail or store no lines. */
export const findSilentMachines: FleetTask = async (database, settings, signal) => {
  const access = openLogServers(database, settings);
  if ('skipped' in access) {
    database.transaction(
      (transaction) =>
        listResults(transaction).forEach(({ machineId: id }) => endChecks(transaction, id, [logSilenceCheckKey])),
      { behavior: 'immediate' },
    );
    return access;
  }
  checkFleetHostAgain(database, settings, access.servers);
  const machineIds = listCheckedMachines(database).map(({ id }) => id);
  const ids = readJournalIds(database, machineIds);
  const journalIds = [...ids.values()].flatMap((id) => ('id' in id ? [id.id] : []));
  const now = new Date();
  const answers = await readServerLines(access, { journalIds, now, signal });
  const looks = await Promise.all(
    answers.map(async (answer): Promise<ServerLook> => {
      const store =
        'problem' in answer ? null : await readStore(answer.server, access.readToken, { journalIds, now, signal });
      return { ...answer, store };
    }),
  );
  const results = listResults(database);
  const silentBefore = new Set(
    results
      .filter(({ differences }) => differences?.some(({ id }) => isSilenceId(id)))
      .map(({ machineId }) => machineId),
  );
  const round = {
    servers: noteAnswers(database, looks, now),
    ids,
    silentBefore,
    judgedBefore: new Set(results.map(({ machineId }) => machineId)),
    now,
    calm: findCalm(database),
  };
  for (const machineId of machineIds) judge(database, settings, machineId, round);
  // Also when no server responded: the checks say so, and the log server's machine gets the finding.
  return undefined;
};
