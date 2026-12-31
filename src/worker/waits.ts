import type { DueTask } from '../server/schedules/schedules';
import type { RunTimings, WaitReason } from '../shared';

type Waits = NonNullable<RunTimings['waits']>;
interface Waiting {
  dueAt: number;
  seenAt: number;
  reason: WaitReason;
  waits: Waits;
}

/** The loop looks every second, so less than this says nothing. */
const shortestReasonMilliseconds = 3000;
/** Between two looks the loop can stand still, such as for a backup. More than this is not the fault of what was seen before. */
const longestGapMilliseconds = 60_000;
const waitingTasks = new Map<string, Waiting>();
let lookAt = 0;
let lookBeforeAt = 0;

const keyOf = ({ taskKey, machineId }: DueTask) => `${taskKey} ${machineId ?? ''}`;

const add = (waits: Waits, reason: WaitReason, milliseconds: number) => {
  if (milliseconds > 0) waits[reason] = (waits[reason] ?? 0) + milliseconds;
};

/** Before the worker looks for due tasks. */
export function startLook(now = Date.now()) {
  lookBeforeAt = lookAt;
  lookAt = now;
}

/** The task stays due for this reason. */
export function noteWait(due: DueTask, reason: WaitReason, now = Date.now()) {
  waitingTasks.set(keyOf(due), { dueAt: due.dueAt.getTime(), seenAt: now, reason, waits: addUpWaits(due, now) });
}

/** For a task that starts now: how long it waited, and for what. */
export function takeWaits(due: DueTask, now = Date.now()): Pick<RunTimings, 'waited' | 'waits'> {
  const waits = addUpWaits(due, now);
  waitingTasks.delete(keyOf(due));
  const waited = Object.values(waits).reduce((sum, milliseconds) => sum + milliseconds, 0);
  const told = Object.entries(waits).filter(([, milliseconds]) => milliseconds >= shortestReasonMilliseconds);
  return { waited, ...(told.length > 0 && { waits: Object.fromEntries(told) }) };
}

function addUpWaits(due: DueTask, now: number): Waits {
  const waiting = waitingTasks.get(keyOf(due));
  // When a look in between did not find it, it was not due then, such as on a machine that could not be checked.
  if (waiting?.dueAt === due.dueAt.getTime() && waiting.seenAt >= lookBeforeAt) {
    const waits = { ...waiting.waits };
    const elapsed = now - waiting.seenAt;
    add(waits, waiting.reason, Math.min(elapsed, longestGapMilliseconds));
    add(waits, 'fleet', elapsed - longestGapMilliseconds);
    return waits;
  }
  const waits: Waits = {};
  // `dueAt` alone can be weeks ago for a schedule that was off, or for a new machine.
  add(waits, 'fleet', now - Math.max(due.dueAt.getTime(), due.waitsFrom?.getTime() ?? 0, lookBeforeAt));
  return waits;
}
