import { setTimeout as wait } from 'node:timers/promises';
import { describeError, writeLog } from '../server/log';

const retryMilliseconds = 1000;

/**
 * For what blocks machines and updates until it is saved. Tries again after any error, and at least once also when the
 * worker stops. Undefined when it stops before that.
 */
export async function saveUntilItWorks<Result>(
  save: () => Result,
  { signal, problem }: { signal: AbortSignal; problem: string },
): Promise<Result | undefined> {
  let lastReason: string | undefined;
  for (;;) {
    try {
      return save();
    } catch (error) {
      const reason = describeError(error);
      // Once, because with a full disk this can take days, and the log is on that disk too.
      if (reason !== lastReason) writeLog('error', problem, { error: reason });
      lastReason = reason;
    }
    if (signal.aborted) return undefined;
    await wait(retryMilliseconds, undefined, { signal }).catch(() => undefined);
  }
}
