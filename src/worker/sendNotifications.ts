import type { Database } from '../server/database/connection';
import {
  longestPauseMilliseconds,
  settleInterrupted,
  settleMessage,
  takeMessage,
} from '../server/notifications/outbox';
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
  settleInterrupted(
    database,
    saved.targets.map(({ format }) => format),
  );
  // All of them end before the run does, also when one breaks. The next run takes what is still marked as being sent for interrupted.
  const results = await Promise.allSettled(
    saved.targets.map(async ({ format }) => {
      const problem = await sendWaiting(format, { database, settings, signal });
      return problem && `${notificationFormatLabels[format]}: ${problem}`;
    }),
  );
  const broken = results.find((result) => result.status === 'rejected');
  if (broken) throw broken.reason;
  const found = results.flatMap((result) => (result.status === 'fulfilled' && result.value) || []);
  if (found.length > 0) throw new Error(found.join('. '));
};

interface SendOptions {
  database: Database;
  settings: WorkerSettings;
  signal: AbortSignal;
}

const listTargets = (settings: WorkerSettings): NotificationTarget[] => {
  const saved = readTargets(settings);
  return saved.state === 'set' ? saved.targets : [];
};

/** Sends to one target until nothing waits or something fails. Gives the problem that the target has now. */
async function sendWaiting(
  format: NotificationFormat,
  { database, settings, signal }: SendOptions,
): Promise<string | null> {
  const state = readTargetState(database, format);
  if (state && isPaused(state.retryAt)) return state.problem;
  while (!signal.aborted) {
    // Read again for each message, because the owner can change or remove the address meanwhile.
    const target = listTargets(settings).find((one) => one.format === format);
    const message = target && takeMessage(database, format);
    if (!message) return target ? (readTargetState(database, format)?.problem ?? null) : null;
    const outcome = await sendMessage(target, message, { discordAddress: settings.FLEET_DISCORD_ADDRESS, signal });
    const problem = await saveWhenPossible(() => saveOutcome({ database, settings, target, message, outcome }), signal);
    // The target takes the others, so they need not wait for the one that it refuses.
    if (problem && !isMessageRefused(outcome)) return problem;
  }
  return null;
}

interface SentMessage {
  database: Database;
  settings: WorkerSettings;
  target: NotificationTarget;
  message: { id: string; attempts: number };
  outcome: SendOutcome;
}

/** Gives the problem of the target. Null as well when the owner replaced it meanwhile, because the new one has nothing to do with it. */
function saveOutcome({ database, settings, target, message: { id, attempts }, outcome }: SentMessage): string | null {
  const { format, address } = target;
  const targets = listTargets(settings);
  const isInUse = targets.some((one) => one.format === format && one.address === address);
  // With no target left the message stays in the outbox, unless it arrived.
  const formats = targets.length > 0 ? targets.map((one) => one.format) : [format];
  // An answer about the message shows that the target works.
  const isTargetFine = outcome.status === 'delivered' || isMessageRefused(outcome);
  const failures = isTargetFine ? 0 : (readTargetState(database, format)?.failures ?? 0) + 1;
  const pause = findPause(outcome, isMessageRefused(outcome) ? attempts + 1 : failures);
  const retryAt = outcome.status === 'delivered' ? null : new Date(Date.now() + pause);
  const problem = outcome.status === 'delivered' ? null : outcome.problem;
  database.transaction(
    (transaction) => {
      settleMessage(transaction, { id, format, formats, outcome, retryAt });
      if (isInUse)
        writeTargetState(transaction, format, {
          problem,
          failures,
          retryAt: isTargetFine ? null : (retryAt?.toISOString() ?? null),
        });
    },
    { behavior: 'immediate' },
  );
  return isInUse ? problem : null;
}

const isMessageRefused = (outcome: SendOutcome) => outcome.status === 'failed' && outcome.isMessageRefused === true;

/** A pause that is longer than any can be comes from a clock that was set back. */
function isPaused(retryAt: string | null): boolean {
  const left = retryAt === null ? 0 : Date.parse(retryAt) - Date.now();
  return left > 0 && left <= longestAskedPauseMilliseconds;
}

const findPause = (outcome: SendOutcome, failures: number): number =>
  (outcome.status === 'failed' ? outcome.pauseMilliseconds : null) ??
  Math.min(firstPauseMilliseconds * 2 ** (failures - 1), longestPauseMilliseconds);
