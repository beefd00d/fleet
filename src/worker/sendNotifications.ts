import type { Database } from '../server/database/connection';
import {
  longestPauseMilliseconds,
  settleInterrupted,
  countFailures,
  markRefused,
  takeRefusedMessage,
  settleMessage,
  takeMessage,
  takeOtherMessage,
  type TakenMessage,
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
/** So many failures on one message, until another one shows whether the target or the message is at fault. */
const failuresBeforeOther = 3;
/** How many others are tried behind it in one run. */
const mostOthers = 5;
/** A target can ask for a longer pause than Fleet's own. */
const longestAskedPauseMilliseconds = 3_600_000;

/**
 * Empties the outbox. The targets do not wait for each other, and after a failure one gets nothing until its pause has ended. Throws with what is
 * wrong at the targets, which the page Schedules shows.
 */
export const sendNotifications: FleetTask = async (database, settings, signal) => {
  const saved = readTargets(settings);
  if (saved.state === 'missing') return { isNotSetUp: true };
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
  return undefined;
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

type Take = (database: Database, format: NotificationFormat) => TakenMessage | undefined;

interface Attempt {
  message: TakenMessage;
  outcome: SendOutcome;
  /** That the target has now. */
  problem: string | null;
}

/** Sends one message. Undefined when there is none, or no target any more. */
async function sendOne(
  format: NotificationFormat,
  take: Take,
  { database, settings, signal, isProbe = false }: SendOptions & { isProbe?: boolean },
): Promise<Attempt | undefined> {
  // Read again for each message, because the owner can change or remove the address meanwhile.
  const target = listTargets(settings).find((one) => one.format === format);
  const message = !signal.aborted && target && take(database, format);
  if (!message) return undefined;
  const outcome = await sendMessage(target, message, { discordAddress: settings.FLEET_DISCORD_ADDRESS, signal });
  const save = () => saveOutcome({ database, settings, target, message, outcome, isProbe });
  return { message, outcome, problem: (await saveWhenPossible(save, signal)) ?? null };
}

/** Sends to one target until nothing waits or something fails. Gives the problem that the target has now. */
async function sendWaiting(format: NotificationFormat, options: SendOptions): Promise<string | null> {
  const { database, settings } = options;
  const state = readTargetState(database, format);
  if (state && isPaused(state.retryAt)) return state.problem;
  let hasFoundBadOne = false;
  for (;;) {
    const attempt = await sendOne(format, takeMessage, options);
    if (!attempt) {
      const isSet = listTargets(settings).some((one) => one.format === format);
      return isSet && !options.signal.aborted ? (readTargetState(database, format)?.problem ?? null) : null;
    }
    const { message, outcome, problem } = attempt;
    // The target takes the others, so they need not wait for the one that it refuses.
    if (!problem || isAboutMessage(message, format, outcome)) continue;
    if (!isUnclear(outcome)) return problem;
    if (!hasFoundBadOne && countFailures(message, format) + 1 < failuresBeforeOther) return problem;
    if (!(await hasTakenOther(format, message.id, options))) return problem;
    hasFoundBadOne = true;
  }
}

/** Whether the target takes another message than the one on which it just failed. Then those on which it failed go behind the others. */
async function hasTakenOther(format: NotificationFormat, id: string, options: SendOptions): Promise<boolean> {
  const { database } = options;
  const suspects = [id];
  for (let count = 0; count < mostOthers; count += 1) {
    const attempt = await sendOne(format, (...place) => takeOtherMessage(...place, suspects), {
      ...options,
      isProbe: true,
    });
    if (!attempt) return false;
    const { message, outcome } = attempt;
    if (outcome.status === 'delivered') {
      suspects.forEach((suspect) => markRefused(database, suspect, format));
      // At once, because the target can have come back between the two.
      for (const suspect of suspects)
        await sendOne(format, (...place) => takeRefusedMessage(...place, suspect), options);
      return true;
    }
    if (isUnclear(outcome)) suspects.push(message.id);
    else if (!isAboutMessage(message, format, outcome)) return false;
  }
  return false;
}

const isUnclear = (outcome: SendOutcome) => outcome.status === 'failed' && outcome.blame === 'unclear';

interface SentMessage {
  database: Database;
  settings: WorkerSettings;
  target: NotificationTarget;
  message: TakenMessage;
  outcome: SendOutcome;
  /** Only to learn which side is at fault, so it is no further failure of the target. */
  isProbe: boolean;
}

/** Gives the problem of the target. Null as well when the owner replaced it meanwhile, because the new one has nothing to do with it. */
function saveOutcome({ database, settings, target, message, outcome, isProbe }: SentMessage): string | null {
  const { format, address } = target;
  const targets = listTargets(settings);
  const isInUse = targets.some((one) => one.format === format && one.address === address);
  // With no target left the message stays in the outbox, unless it arrived.
  const formats = targets.length > 0 ? targets.map((one) => one.format) : [format];
  const isMessageAtFault = isAboutMessage(message, format, outcome);
  const isTargetFine = outcome.status === 'delivered' || isMessageAtFault;
  const failures = isTargetFine ? 0 : (readTargetState(database, format)?.failures ?? 0) + (isProbe ? 0 : 1);
  const pause = findPause(outcome, isMessageAtFault ? message.attempts + 1 : failures);
  const retryAt = outcome.status === 'delivered' ? null : new Date(Date.now() + pause);
  const problem = outcome.status === 'delivered' ? null : outcome.problem;
  database.transaction(
    (transaction) => {
      settleMessage(transaction, { message, format, formats, outcome, retryAt });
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

/** Says nothing about the target. One that it refused before is still refused, whatever it says this time. */
const isAboutMessage = (message: TakenMessage, format: NotificationFormat, outcome: SendOutcome) =>
  outcome.status === 'failed' &&
  (outcome.blame === 'message' || (outcome.blame === 'unclear' && message.deliveries?.[format] === 'refused'));

/** A pause that is longer than any can be comes from a clock that was set back. */
function isPaused(retryAt: string | null): boolean {
  const left = retryAt === null ? 0 : Date.parse(retryAt) - Date.now();
  return left > 0 && left <= longestAskedPauseMilliseconds;
}

const findPause = (outcome: SendOutcome, failures: number): number =>
  (outcome.status === 'failed' ? outcome.pauseMilliseconds : null) ??
  Math.min(firstPauseMilliseconds * 2 ** Math.max(failures - 1, 0), longestPauseMilliseconds);
