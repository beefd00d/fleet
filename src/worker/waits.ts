import type { DueTask } from '../server/schedules/schedules';
import type { RunTimings, WaitReason } from '../shared';

interface Waiting {
  dueAt: number;
  lastLookAt: number;
  reason: WaitReason;
  waits: NonNullable<RunTimings['waits']>;
}

/** The loop looks every second, so less than this says nothing. */
const shortestWaitMilliseconds = 3000;
/** Between two looks the loop can stand still, such as for a backup. More than this is not the fault of what was seen before. */
const longestGapMilliseconds = 60_000;
const waitingTasks = new Map<string, Waiting>();

const keyOf = ({ taskKey, machineId }: DueTask) => `${taskKey} ${machineId ?? ''}`;

/** The task stays due for this reason. */
export function noteWait(due: DueTask, reason: WaitReason, now = Date.now()) {
  const waiting = continueWait(due, now);
  if (waiting) waiting.reason = reason;
  else waitingTasks.set(keyOf(due), { dueAt: due.dueAt.getTime(), lastLookAt: now, reason, waits: {} });
}

/** For a task that starts now: how long it waited for what. What nobody saw was before the worker looked. */
export function takeWaits(due: DueTask, now = Date.now()): RunTimings['waits'] {
  const waits = { ...continueWait(due, now)?.waits };
  waitingTasks.delete(keyOf(due));
  const seen = Object.values(waits).reduce((sum, milliseconds) => sum + milliseconds, 0);
  const unseen = now - due.dueAt.getTime() - seen;
  if (unseen >= shortestWaitMilliseconds) waits[due.hasWindow ? 'window' : 'fleet'] = unseen;
  return Object.keys(waits).length > 0 ? waits : undefined;
}

function continueWait(due: DueTask, now: number): Waiting | undefined {
  const waiting = waitingTasks.get(keyOf(due));
  if (waiting?.dueAt !== due.dueAt.getTime()) return undefined;
  const elapsed = Math.max(0, Math.min(now - waiting.lastLookAt, longestGapMilliseconds));
  if (elapsed > 0) waiting.waits[waiting.reason] = (waiting.waits[waiting.reason] ?? 0) + elapsed;
  waiting.lastLookAt = now;
  return waiting;
}
