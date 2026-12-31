import type { Database } from '../server/database/connection';
import { settleInterrupted, settleMessage, takeMessage } from '../server/notifications/outbox';
import { sendMessage, type SendOutcome } from '../server/notifications/sendMessage';
import {
  readTargets,
  readTargetState,
  unreadableTargetsProblem,
  writeTargetState,
} from '../server/notifications/targets';
import { saveWhenPossible } from '../server/saveWhenPossible';
import type { WorkerSettings } from '../server/settings';
import { notificationFormatLabels, type NotificationFormat, type NotificationTarget } from '../shared';
import type { FleetTask } from './tasks/task';

const firstPauseMilliseconds = 60_000;
/** Short enough that a new critical finding does not wait for long once the target is back. */
const longestPauseMilliseconds = 15 * 60_000;
/** A target can ask for a longer pause than Fleet's own. */
const longestAskedPauseMilliseconds = 3_600_000;

/**
 * Empties the outbox. The targets do not wait for each other, and after a failure one gets nothing until its pause has ended. Throws with what is
 * wrong at the targets, which the page Schedules shows.
 */
export const sendNotifications: FleetTask = async (database, settings, signal) => {
  const saved = readTargets(settings);
  if (saved.state === 'missing') return;
  if (saved.state === 'unreadable') throw new Error(unreadableTargetsProblem);
  const formats = saved.targets.map(({ format }) => format);
  settleInterrupted(database, formats);
  const problems = await Promise.all(
    saved.targets.map(async (target) => {
      const problem = await sendWaiting(target, { database, settings, signal, formats });
      return problem && `${notificationFormatLabels[target.format]}: ${problem}`;
    }),
  );
  const found = problems.filter(Boolean);
  if (found.length > 0) throw new Error(found.join('. '));
};

interface SendOptions {
  database: Database;
  settings: WorkerSettings;
  signal: AbortSignal;
  formats: NotificationFormat[];
}

/** Sends to one target until nothing waits or something fails. Gives the problem that the target has now. */
async function sendWaiting(
  target: NotificationTarget,
  { database, settings, signal, formats }: SendOptions,
): Promise<string | null> {
  const { format } = target;
  const state = readTargetState(database, format);
  if (state && isPaused(state.retryAt)) return state.problem;
  while (!signal.aborted) {
    const message = takeMessage(database, format);
    if (!message) return readTargetState(database, format)?.problem ?? null;
    const outcome = await sendMessage(target, message, { discordAddress: settings.FLEET_DISCORD_ADDRESS, signal });
    const failures = outcome.status === 'delivered' ? 0 : (readTargetState(database, format)?.failures ?? 0) + 1;
    const retryAt = outcome.status === 'delivered' ? null : new Date(Date.now() + findPause(outcome, failures));
    const problem = outcome.status === 'delivered' ? null : outcome.problem;
    await saveWhenPossible(
      () =>
        database.transaction(
          (transaction) => {
            settleMessage(transaction, { id: message.id, format, formats, outcome, retryAt });
            writeTargetState(transaction, format, { problem, failures, retryAt: retryAt?.toISOString() ?? null });
          },
          { behavior: 'immediate' },
        ),
      signal,
    );
    if (problem) return problem;
  }
  return null;
}

/** A pause that is longer than any can be comes from a clock that was set back. */
function isPaused(retryAt: string | null): boolean {
  const left = retryAt === null ? 0 : Date.parse(retryAt) - Date.now();
  return left > 0 && left <= longestAskedPauseMilliseconds;
}

const findPause = (outcome: SendOutcome, failures: number): number =>
  (outcome.status === 'failed' ? outcome.pauseMilliseconds : null) ??
  Math.min(firstPauseMilliseconds * 2 ** (failures - 1), longestPauseMilliseconds);
