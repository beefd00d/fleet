import type { Transaction } from '../../server/database/connection';
import { writeLog } from '../../server/log';
import type { WorkerSettings } from '../../server/settings';
import { applyTrueNasAnswer } from '../../server/trueNas/trueNasReading';
import { readTrueNasAccess, removeTrueNasAccess, type TrueNasAccess } from '../../server/trueNas/trueNasAccess';
import {
  listFormerTrueNas,
  listTrueNasWithKey,
  readTrueNasSnapshot,
  saveTrueNasSnapshot,
  trueNasKey,
} from '../../server/trueNas/trueNasSnapshot';
import type { TrueNasData, TrueNasSnapshot } from '../../shared';
import type { FleetTask } from '../tasks/task';
import { readTrueNasData } from './readTrueNasData';
import { reachTrueNas } from './reachTrueNas';
import { TrueNasError } from './trueNasClient';

/** For one system. Longer than all its answers may take together, so that slow ones do not lose the others. */
const readingMilliseconds = 180_000;

type Outcome = { data: TrueNasData } | { error: TrueNasError };

function save(transaction: Transaction, { settings, machineId, access, outcome }: SaveOptions, askedAt: Date) {
  const before = readTrueNasSnapshot(transaction, machineId);
  const saved = readTrueNasAccess(settings, machineId);
  // The owner can have removed it, or entered another key or address meanwhile. The next look then has the answer.
  const isSameAccess =
    access === null
      ? saved.state !== 'set'
      : saved.state === 'set' && JSON.stringify(saved.access) === JSON.stringify(access);
  if (!before || !isSameAccess) return;
  const found: TrueNasSnapshot =
    'data' in outcome
      ? { data: outcome.data, problem: null }
      : {
          data: before.data,
          problem: {
            kind: outcome.error.kind,
            text: outcome.error.message,
            failedAt: askedAt.toISOString(),
            fingerprint: outcome.error.fingerprint,
          },
        };
  saveTrueNasSnapshot(transaction, machineId, found, 'data' in outcome ? askedAt : before.readAt);
  applyTrueNasAnswer(transaction, settings, { machineId, source: trueNasKey, now: askedAt });
}

interface SaveOptions {
  settings: WorkerSettings;
  machineId: string;
  /** Null when the saved one cannot be opened. */
  access: TrueNasAccess | null;
  outcome: Outcome;
}

const unreadableProblem = new TrueNasError(
  'key',
  "The saved API key cannot be decrypted. Fleet's secret key is missing or has changed. Enter the API key again",
);

/**
 * Asks every TrueNAS system that Fleet has a key for. It only looks, and one that fails holds up no other. This goes beyond the spec, which
 * has Pulse read them. `docs/architecture.md` says what to delete to be without it.
 */
export const readTrueNas: FleetTask = async (database, settings, signal) => {
  // Another main role, or no longer in use: a key that nothing needs must not stay.
  for (const { id } of listFormerTrueNas(database)) removeTrueNasAccess(database, settings, id, 'fleet');
  const systems = listTrueNasWithKey(database);
  if (systems.length === 0) return { isNotSetUp: true };
  await Promise.all(
    systems.map(async ({ id: machineId }) => {
      const saved = readTrueNasAccess(settings, machineId);
      if (saved.state === 'missing') return;
      const access = saved.state === 'set' ? saved.access : null;
      let outcome: Outcome;
      try {
        if (!access) throw unreadableProblem;
        const limit = AbortSignal.any([signal, AbortSignal.timeout(readingMilliseconds)]);
        const data = await reachTrueNas(database, { machineId, access, settings, signal: limit }, readTrueNasData);
        outcome = { data };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TrueNasError) outcome = { error };
        else {
          // Only the type, because nobody knows what is in the message.
          writeLog('error', 'Reading a TrueNAS system failed', {
            machineId,
            error: error instanceof Error ? error.name : 'unknown',
          });
          outcome = {
            error: new TrueNasError('answer', 'Fleet could not read TrueNAS. Details are in the worker log'),
          };
        }
      }
      const askedAt = new Date();
      database.transaction((transaction) => save(transaction, { settings, machineId, access, outcome }, askedAt), {
        behavior: 'immediate',
      });
    }),
  );
  return undefined;
};
