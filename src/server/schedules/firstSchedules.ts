import { shiftTiming, taskDefinitions, type TaskDefinition, type TaskKey } from '../../shared';
import { readDefaultTimezone } from '../settings';
import { offsetMinutesAt } from '../systemDetails/dayBounds';

const winter = new Date('2026-01-01T00:00:00Z');
const summer = new Date('2026-07-01T00:00:00Z');

/**
 * The schedule that a new Fleet has, in UTC. With the offset of winter time, which is the smaller one on both halves of the earth, so that it is the
 * same on every day of the year. In the timezone of the installation and not in the one that the owner chose, which moves no schedule.
 */
export function readFirstSchedule(taskKey: TaskKey): TaskDefinition['first'] {
  const { enabled, ...timing } = taskDefinitions[taskKey].first;
  const timezone = readDefaultTimezone();
  const offset = Math.min(offsetMinutesAt(winter, timezone), offsetMinutesAt(summer, timezone));
  const inUtc = shiftTiming(timing, -offset);
  if (!inUtc) throw new Error(`The first schedule of ${taskKey} cannot be written in UTC`);
  return { ...inUtc, enabled };
}
