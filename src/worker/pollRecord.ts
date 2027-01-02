import type { Database } from '../server/database/connection';
import { describeError, writeLog } from '../server/log';
import { addPollHours, describePollRun, savePollHours, type PollHour } from '../server/schedules/pollHours';
import type { TaskOutcome } from '../server/schedules/schedules';
import type { PollState, TaskKey } from '../shared';

/** Hours of single polls, about eight days of all. Without an end it would grow as long as the database cannot be written. */
const mostUnsaved = 2000;
/** Not saved yet, the oldest hour first. A crash of the worker loses it. */
const unsaved = new Map<string, PollHour>();
let lastProblem: string | undefined;

/** Keeps only in memory how long the poll took, so that it waits for nothing. */
export async function measurePoll(taskKey: TaskKey, poll: () => Promise<TaskOutcome>, signal: AbortSignal) {
  const startedAt = new Date();
  // Unlike the time of day, this one is never set back.
  const begin = performance.now();
  const note = (state: PollState) => {
    const run = describePollRun({ taskKey, startedAt, duration: Math.round(performance.now() - begin), state });
    const key = `${taskKey} ${run.hour.getTime()}`;
    const present = unsaved.get(key);
    unsaved.set(key, present ? addPollHours(present, run) : run);
    const [oldest] = unsaved.keys();
    if (unsaved.size > mostUnsaved && oldest !== undefined) unsaved.delete(oldest);
  };
  try {
    const outcome = await poll();
    note(outcome ? 'skipped' : 'succeeded');
    return outcome;
  } catch (error) {
    note(signal.aborted ? 'interrupted' : 'failed');
    throw error;
  }
}

/** Once a minute and at the end. Never throws: what could not be saved is kept for the next time. */
export function savePollRecord(database: Database) {
  if (unsaved.size === 0) return;
  try {
    savePollHours(database, [...unsaved.values()]);
    // Nothing was added meanwhile, because all of this is synchronous.
    unsaved.clear();
    lastProblem = undefined;
  } catch (error) {
    const problem = describeError(error);
    if (problem !== lastProblem)
      writeLog('warning', 'The times of the polls could not be saved yet', { error: problem });
    lastProblem = problem;
  }
}
