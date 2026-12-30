import { setTimeout as wait } from 'node:timers/promises';
import { isDiskFull } from './disk';
import { writeLog } from './log';

const defaultRetryMilliseconds = 10_000;

/**
 * For the worker. Repeats what must be saved until the disk has room for it. Undefined when the worker is asked to stop
 * before that.
 */
export async function saveWhenPossible<Result>(
  save: () => Result | Promise<Result>,
  signal: AbortSignal,
  retryMilliseconds = defaultRetryMilliseconds,
): Promise<Result | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await save();
    } catch (error) {
      if (!isDiskFull(error)) throw error;
    }
    if (attempt === 1) writeLog('warning', 'The disk is full. The worker waits for space');
    await wait(retryMilliseconds, undefined, { signal }).catch(() => undefined);
    if (signal.aborted) return undefined;
  }
}
