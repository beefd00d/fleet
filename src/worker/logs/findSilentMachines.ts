import { eq, inArray } from 'drizzle-orm';
import { endChecks } from '../../server/checks/endChecks';
import { isSilenceId } from '../../server/checks/judges/logs';
import type { LogLook } from '../../server/checks/observation';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import type { Database, Reader, Transaction } from '../../server/database/connection';
import { checkResult, machine } from '../../server/database/schema';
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
import { logSilenceCheckKey, readAuditCheck, silentMinutes } from '../../shared';
import type { FleetTask } from '../tasks/task';
import { openLogServers, readServerLines, type ServerLines } from './askLogServers';

const silentMilliseconds = silentMinutes * 60_000;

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

interface FoundServer {
  look: ServerLines;
  name: string;
  state: LogServerState;
}

/** Of two looks, when none was missed. */
const findLongestPause = (database: Reader) =>
  Math.max(silentMilliseconds, readOldestAcceptable(database, 'log_silence') ?? 0);

/** Saves for each server whether it answered. */
const noteAnswers = (database: Database, looks: readonly ServerLines[], now: Date): FoundServer[] =>
  database.transaction(
    (transaction) => {
      const longestPause = findLongestPause(transaction);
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
        const state =
          'problem' in look
            ? { lastAnswerAt: isAskedOften ? before.lastAnswerAt : at, answersSince: null }
            : { lastAnswerAt: at, answersSince: (isAskedOften && before.answersSince) || at };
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
  now: Date;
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

/** Null when the machine neither sends logs nor is a log server. */
function lookAt(transaction: Transaction, machineId: string, round: Round): LogLook | null {
  const { servers, ids, silentBefore, now } = round;
  const id = ids.get(machineId);
  const journalId = id && 'id' in id ? id.id : undefined;
  const places = servers.map(({ look, name, state }) => {
    // It gets first what waited for it, so the newest lines come last.
    const isBack = state.answersSince !== null && now.getTime() - Date.parse(state.answersSince) < silentMilliseconds;
    return {
      machineId: look.server.machineId,
      name,
      lastLineAt: ('lines' in look && journalId && look.lines.get(journalId)?.last) || null,
      notChecked:
        'problem' in look
          ? `The log server ${name} does not respond`
          : isBack
            ? `The log server ${name} has responded for less than ${silentMinutes} minutes`
            : null,
    };
  });
  const own = servers.find(({ look }) => look.server.machineId === machineId)?.state;
  const ownServer = own ? { silentSince: own.answersSince === null ? own.lastAnswerAt : null } : null;
  const isSending =
    places.some(({ lastLineAt }) => lastLineAt !== null) ||
    isSetToSend(transaction, machineId) ||
    // Also when the program is turned off: a finding ends with a line, or when the owner says that it is expected.
    silentBefore.has(machineId);
  if (!isSending) return ownServer && { servers: [], notChecked: null, ownServer };
  return { servers: places, notChecked: findExcuse(transaction, machineId, round), ownServer };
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

/** Finds the machines whose lines stopped arriving, on each log server by itself, and the log servers that do not answer. */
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
  const machineIds = listCheckedMachines(database).map(({ id }) => id);
  const ids = readJournalIds(database, machineIds);
  const journalIds = [...ids.values()].flatMap((id) => ('id' in id ? [id.id] : []));
  const now = new Date();
  const looks = await readServerLines(access, { journalIds, now, signal });
  const silentBefore = new Set(
    listResults(database)
      .filter(({ differences }) => differences?.some(({ id }) => isSilenceId(id)))
      .map(({ machineId }) => machineId),
  );
  const round = { servers: noteAnswers(database, looks, now), ids, silentBefore, now };
  for (const machineId of machineIds) judge(database, settings, machineId, round);
  const [first] = looks;
  if (first && 'problem' in first && looks.every((one) => 'problem' in one)) throw new Error(first.problem);
  return undefined;
};
