import { isLeftOut, type UpdateUrgency } from '../../shared';
import type { updateState } from '../database/schema';
import { formatDay } from './formatDay';
import { judgeSupport } from './systemSupport';

const millisecondsPerDay = 86_400_000;
/** From this age of the package lists on, their count says nothing. */
const oldestListsDays = 3;
// The table "Warnings" in section 6 of the spec.
const daysWithAutomatic = 2;
const daysWithoutAutomatic = 7;
const daysUntilCritical = 30;
const daysWithoutSuccess = 3;
const daysUntilRestart = 7;

type State = typeof updateState.$inferSelect;

const isOlder = (moment: Date, days: number, now: Date) => now.getTime() - moment.getTime() > days * millisecondsPerDay;

/** Against now and not against the look: a machine that does not answer any more gets no fresher lists. */
export const areListsOld = ({ listsRefreshedAt }: Pick<State, 'listsRefreshedAt'>, now: Date): boolean =>
  !listsRefreshedAt || isOlder(listsRefreshedAt, oldestListsDays, now);

function judgeWaiting({ packages }: State, isAutomatic: boolean, now: Date) {
  const waitsOver = (days: number, among = packages) =>
    among.some(({ isSecurity, firstSeenAt }) => isSecurity && isOlder(new Date(firstSeenAt), days, now));
  const describe = (days: number) => `Security updates wait for over ${days} days`;
  if (waitsOver(daysUntilCritical)) return { critical: describe(daysUntilCritical) };
  if (waitsOver(daysWithoutAutomatic)) return { warning: describe(daysWithoutAutomatic) };
  // Automatic updates never install the ones that they leave out, so those are not late yet.
  const expected = packages.filter(({ name }) => !isLeftOut(name));
  return isAutomatic && waitsOver(daysWithAutomatic, expected) ? { warning: describe(daysWithAutomatic) } : {};
}

function judgeEndOfSupport({ supportEnds }: State, now: Date) {
  const support = judgeSupport(supportEnds, now);
  if (supportEnds === null) return {};
  if (support === 'ended') return { critical: `No security updates since ${formatDay(supportEnds)}` };
  return support === 'ends_soon' ? { warning: `Support ends on ${formatDay(supportEnds)}` } : {};
}

/** How much a machine needs the owner because of its updates, and why. The reasons are only those that the spec warns about. */
export function judgeUrgency(
  state: State,
  isAutomatic: boolean,
  now: Date,
): { urgency: UpdateUrgency; reasons: string[] } {
  const { lastAutoRunAt, lastAutoSuccessAt, restartNeeded, restartNeededSince, securityCount, otherCount } = state;
  // A machine that has not run them yet can be new.
  const isAutomaticFailing =
    isAutomatic && lastAutoRunAt && (!lastAutoSuccessAt || isOlder(lastAutoSuccessAt, daysWithoutSuccess, now));
  const isRestartLate = restartNeeded && restartNeededSince && isOlder(restartNeededSince, daysUntilRestart, now);
  const found: { critical?: string; warning?: string }[] = [
    judgeEndOfSupport(state, now),
    judgeWaiting(state, isAutomatic, now),
    isAutomaticFailing ? { warning: `Automatic updates have not worked for ${daysWithoutSuccess} days` } : {},
    isRestartLate ? { warning: `Restart needed for over ${daysUntilRestart} days` } : {},
  ];
  const criticals = found.flatMap(({ critical }) => critical ?? []);
  const reasons = [...criticals, ...found.flatMap(({ warning }) => warning ?? [])];
  if (criticals.length > 0) return { urgency: 'critical', reasons };
  if (reasons.length > 0) return { urgency: 'warning', reasons };
  if (securityCount === null || otherCount === null || areListsOld(state, now)) return { urgency: 'unknown', reasons };
  return { urgency: securityCount + otherCount > 0 || restartNeeded ? 'waiting' : 'none', reasons };
}
