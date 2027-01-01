import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader, Transaction } from '../../server/database/connection';
import { monitor, monitorLocation, monitorState } from '../../server/database/schema';
import { describeError, writeLog } from '../../server/log';
import { groupByMachine } from '../../server/machines/groupByMachine';
import { notify } from '../../server/notifications/notify';
import { readSavedSetting, writeSavedSetting } from '../../server/savedSettings';
import type { WorkerSettings } from '../../server/settings';
import { isConfirming } from '../../server/uptime/judgeMonitor';
import { findMachineOfRun } from '../../server/updatesOfMachines/updateRun';
import { rollUp } from '../../server/uptime/rollUp';
import { saveRound, type MonitorRound } from '../../server/uptime/saveRound';
import { idSchema, type PlaceResult } from '../../shared';
import type { FleetTask } from '../tasks/task';
import { checkFrom, type CheckedTarget, type CheckOptions } from './checkFrom';
import { openPlaces, type OpenPlaces } from './openPlaces';

const second = 1000;
/** Of a date such as 2026-12-31. */
const dayCharacters = 10;
/** The scheduler does not start to the second, and a monitor must not wait for the next look because of that. */
const toleranceMilliseconds = 5 * second;
/**
 * For one try from one place, beside the time limit of the monitor: the login, the 9 seconds that a name server without an answer takes, and
 * starting the programs for some hundred monitors at once. Only a place that is silent uses all of it.
 */
const extraMilliseconds = 13 * second;

type Monitor = typeof monitor.$inferSelect;

export const notRegistered = 'The machine that Fleet runs on is not registered yet, so nothing can be checked from it';

/**
 * Looks every 30 seconds at the monitors whose interval has passed. One that fails is tried again at once from every place, and then at each
 * look until that is confirmed or over, together with the other monitors of its machine, so that one message can name the whole machine.
 */
export const checkMonitors: FleetTask = async (database, settings, signal) => {
  // Tests and `pnpm dev` ask nothing outside by themselves.
  if (settings.NODE_ENV !== 'production') return { skipped: 'Fleet checks no monitors while it runs for development' };
  return checkDueMonitors(database, settings, { signal });
};

interface RoundOptions {
  signal: AbortSignal;
  now?: Date;
  open?: typeof openPlaces;
}

export async function checkDueMonitors(
  database: Database,
  settings: WorkerSettings,
  { signal, now = new Date(), open = openPlaces }: RoundOptions,
) {
  database.transaction((transaction) => rollUp(transaction, now), { behavior: 'immediate' });
  const due = listDue(database, now);
  const placeIds = groupByMonitor(database);
  const wanted = new Set(due.flatMap(({ id }) => placeIds.get(id) ?? []));
  const places = due.length > 0 ? open(database, wanted, settings) : undefined;
  if (places === null) throw new Error(notRegistered);
  const faults: Faults = new Map();
  const onFault = ({ id, name }: Monitor, error: unknown) => {
    if (!faults.has(id)) logFault(error);
    faults.set(id, { name, text: describeError(error) });
  };
  const rounds = places ? await checkAll(places, due, placeIds, { signal, onFault }).finally(places.close) : [];
  signal.throwIfAborted();
  database.transaction(
    (transaction) => {
      // Also without a result: a pause can be over.
      saveRound(transaction, rounds, now);
      if (faults.size > 0) announceFault(transaction, faults, now);
    },
    { behavior: 'immediate' },
  );
  if (faults.size > 0) throw new Error(describeFault(faults));
}

/** With the place in the code, and only in the log. */
export const logFault = (error: unknown) =>
  writeLog('error', 'Fleet itself failed while it checked a monitor', {
    error: error instanceof Error ? error.stack : String(error),
  });

/** By the id of the monitor. */
type Faults = Map<string, { name: string; text: string }>;

const describeFault = (faults: Faults) =>
  `Fleet itself failed while it checked ${[...faults.values()].map(({ name }) => name).join(', ')}: ${[...faults.values()][0]?.text}`;

const faultSettingKey = 'uptime_faults';
/** What the owner was told today. */
const toldFaultsSchema = z.object({ day: z.string(), messages: z.int(), monitorIds: z.array(idSchema) });
/** One for each monitor could be hundreds. */
const mostFaultMessages = 5;

/** Once a day for each monitor, because nobody hears about an outage of it until Fleet is repaired. */
function announceFault(transaction: Transaction, faults: Faults, now: Date) {
  const day = now.toISOString().slice(0, dayCharacters);
  const saved = readSavedSetting(transaction, faultSettingKey, toldFaultsSchema);
  const told = saved?.day === day ? saved : { day, messages: 0, monitorIds: [] };
  const isNew = [...faults.keys()].some((id) => !told.monitorIds.includes(id));
  if (!isNew || told.messages >= mostFaultMessages) return;
  const messages = told.messages + 1;
  const isLast = messages === mostFaultMessages;
  notify(transaction, {
    dedupeKey: `monitor-fault:${day}:${messages}`,
    kind: 'finding',
    severity: null,
    machineId: null,
    title: 'Fleet cannot check some of your monitors',
    body: `${describeFault(faults)}. This is a fault of Fleet and not of your sites. Until it is repaired, no outage of these monitors is sure to be reported${isLast ? '. This is the last message about it today, also when it reaches other monitors. The page Schedules shows all of them' : ''}`,
  });
  const monitorIds = [...new Set([...told.monitorIds, ...faults.keys()])];
  writeSavedSetting(transaction, faultSettingKey, { day, messages, monitorIds });
}

const groupByMonitor = (database: Reader) =>
  new Map(
    [
      ...groupByMachine(
        database
          .select({ machineId: monitorLocation.monitorId, place: monitorLocation.machineId })
          .from(monitorLocation)
          .all(),
      ),
    ].map(([monitorId, rows]) => [monitorId, rows.map(({ place }) => place)]),
  );

function listDue(database: Reader, now: Date): Monitor[] {
  const monitors = database.select().from(monitor).where(eq(monitor.enabled, true)).all();
  const states = database.select().from(monitorState).all();
  const statesOf = (id: string) => states.filter(({ monitorId }) => monitorId === id);
  const confirming = new Set(
    monitors.filter(({ id }) => statesOf(id).some((state) => isConfirming(state))).map(({ id }) => id),
  );
  const machines = new Set(
    monitors.flatMap(({ id, machineId }) => (confirming.has(id) && machineId !== null ? [machineId] : [])),
  );
  // An update of several machines waits for them before it goes on.
  const updating = findMachineOfRun(database);
  if (updating !== null) machines.add(updating);
  return monitors.filter(({ id, intervalSeconds, machineId }) => {
    if (confirming.has(id) || (machineId !== null && machines.has(machineId))) return true;
    const checkedAt = Math.max(0, ...statesOf(id).map((state) => state.checkedAt.getTime()));
    const elapsed = now.getTime() - checkedAt;
    // The clock was set back. It must not wait until it is that late again.
    return elapsed < 0 || elapsed >= intervalSeconds * second - toleranceMilliseconds;
  });
}

const checkAll = (
  places: OpenPlaces,
  due: readonly Monitor[],
  placeIds: ReadonlyMap<string, string[]>,
  { signal, onFault }: { signal: AbortSignal; onFault: (target: Monitor, error: unknown) => void },
): Promise<MonitorRound[]> =>
  Promise.all(
    due.map(async (target) => {
      const ids = [places.central.machineId, ...(placeIds.get(target.id) ?? [])];
      const check = () => checkFromAll(places, ids, target, { signal, onFault: (error) => onFault(target, error) });
      const first = await check();
      // A single lost packet must not count, also not as `partial`.
      const results = first.some(({ ok }) => ok === false) ? await check() : first;
      return { monitor: target, results };
    }),
  );

/** All places at once. One that takes too long holds up nobody: it counts as one that could not check. */
export async function checkFromAll(
  places: OpenPlaces,
  machineIds: readonly string[],
  target: Omit<CheckedTarget, 'expectedStatus'> & Pick<Monitor, 'expectedStatus'>,
  { signal, onFault }: Pick<CheckOptions, 'signal' | 'onFault'>,
): Promise<PlaceResult[]> {
  const limit = AbortSignal.timeout(target.timeoutSeconds * second + extraMilliseconds);
  const found = await Promise.all(
    [...new Set(machineIds)].map(async (machineId) => {
      const place = places.get(machineId);
      if (!place) return [];
      return checkFrom(
        place,
        { ...target, expectedStatus: target.expectedStatus ?? [] },
        { signal, resolver: places.central, limit, onFault },
      );
    }),
  );
  signal.throwIfAborted();
  return found.flat();
}
