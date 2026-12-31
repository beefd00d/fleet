import { eq } from 'drizzle-orm';
import type { TrueNasData } from '../../shared';
import type { Reader } from '../database/connection';
import { taskRequest } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readPollState } from '../integrations/integrationHealth';
import { readTrueNasAccess, type KeySettings } from './trueNasAccess';
import { listTrueNasAddresses, listTrueNasMachines, readTrueNasSnapshot, trueNasKey } from './trueNasSnapshot';

const formatIso = (text: string | null) => text && formatMoment(new Date(text));

/** A worker that was stopped in the middle must not leave the page waiting. */
const longestReadingMilliseconds = 120_000;

/** Asked for, or running now. */
export function isReadingTrueNas(database: Reader, now = new Date()): boolean {
  const request = database
    .select({ id: taskRequest.id })
    .from(taskRequest)
    .where(eq(taskRequest.taskKey, 'truenas_read'))
    .get();
  if (request) return true;
  const { lastAttemptAt, lastSuccessAt, problem } = readPollState(database, trueNasKey);
  return (
    lastAttemptAt !== null &&
    problem === null &&
    lastAttemptAt.getTime() !== lastSuccessAt?.getTime() &&
    now.getTime() - lastAttemptAt.getTime() < longestReadingMilliseconds
  );
}

/** The last good answer, and whether it still says how the system is now. */
export function readTrueNasReading(database: Reader, machineId: string, now = new Date()) {
  const saved = readTrueNasSnapshot(database, machineId);
  if (!saved?.data) return null;
  const { oldestAcceptable } = readPollState(database, trueNasKey);
  const isCurrent = oldestAcceptable !== null && now.getTime() - saved.readAt.getTime() <= oldestAcceptable;
  return { data: saved.data, readAt: formatMoment(saved.readAt), isCurrent };
}

const describeData = ({ alerts, replications, startedAt, ...data }: TrueNasData) => ({
  ...data,
  startedAt: formatIso(startedAt),
  alerts: alerts && alerts.map((alert) => ({ ...alert, since: formatIso(alert.since) })),
  replications: replications && replications.map((one) => ({ ...one, endedAt: formatIso(one.endedAt) })),
});

/** Everything that the tab TrueNAS of a machine shows, without the key. Null for a machine that is no TrueNAS system in use. */
export function describeTrueNas(database: Reader, settings: KeySettings, machineId: string, now = new Date()) {
  if (!listTrueNasMachines(database).some(({ id }) => id === machineId)) return null;
  const saved = readTrueNasAccess(settings, machineId);
  const problem = readTrueNasSnapshot(database, machineId)?.problem ?? null;
  const reading = readTrueNasReading(database, machineId, now);
  return {
    access:
      saved.state === 'set'
        ? {
            state: saved.state,
            address: saved.access.address,
            port: saved.access.port,
            username: saved.access.username,
            fingerprint: saved.access.fingerprint,
          }
        : { state: saved.state, address: null, port: null, username: null, fingerprint: null },
    /** Those that the owner can choose from. */
    addresses: listTrueNasAddresses(database, machineId),
    isReading: isReadingTrueNas(database, now),
    problem: problem && { ...problem, failedAt: formatMoment(new Date(problem.failedAt)) },
    reading: reading && { ...reading, data: describeData(reading.data) },
  };
}
export type TrueNasPage = NonNullable<ReturnType<typeof describeTrueNas>>;
export type TrueNasReading = NonNullable<TrueNasPage['reading']>;
