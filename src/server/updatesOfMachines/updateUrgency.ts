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

function judgeWaiting({ packages, heldPackages, checkedAt: now }: State, isAutomatic: boolean) {
  const waitsOver = (days: number, among = packages) =>
    among.some(({ isSecurity, firstSeenAt }) => isSecurity && isOlder(new Date(firstSeenAt), days, now));
  const describe = (days: number) => `Security updates wait for over ${days} days`;
  if (waitsOver(daysUntilCritical)) return { critical: describe(daysUntilCritical) };
  if (waitsOver(daysWithoutAutomatic)) return { warning: describe(daysWithoutAutomatic) };
  // Automatic updates never install these, so they are not late yet.
  const expected = packages.filter(({ name }) => !isLeftOut(name) && !heldPackages?.includes(name));
  return isAutomatic && waitsOver(daysWithAutomatic, expected) ? { warning: describe(daysWithAutomatic) } : {};
}

function judgeEndOfSupport({ supportEnds }: State, now: Date) {
  const support = judgeSupport(supportEnds, now);
  if (supportEnds === null) return {};
  if (support === 'ended') return { critical: `No security updates since ${formatDay(supportEnds)}` };
  return support === 'ends_soon' ? { warning: `Support ends on ${formatDay(supportEnds)}` } : {};
}

interface UrgencyOptions {
  /** Since when the machine should install security updates by itself. Null when it should not. */
  automaticSince: Date | null;
  /** The makers of Proxmox VE give no date for the newest version. */
  canLackSupportEnd: boolean;
  now: Date;
}

/**
 * How much a machine needs the owner because of its updates, and why. The reasons are only those that the spec warns about. Waiting times
 * end at the last look: a machine that does not answer can have installed everything since, and is `unknown` when its lists get old.
 */
export function judgeUrgency(
  state: State,
  { automaticSince, canLackSupportEnd, now }: UrgencyOptions,
): { urgency: UpdateUrgency; reasons: string[] } {
  const { lastAutoSuccessAt, restartNeeded, restartNeededSince, securityCount, otherCount, supportEnds, checkedAt } =
    state;
  // Without a known run too, because then nothing shows that they work.
  const isAutomaticFailing =
    automaticSince &&
    isOlder(automaticSince, daysWithoutSuccess, checkedAt) &&
    (!lastAutoSuccessAt || isOlder(lastAutoSuccessAt, daysWithoutSuccess, checkedAt));
  const isRestartLate = restartNeeded && restartNeededSince && isOlder(restartNeededSince, daysUntilRestart, checkedAt);
  const found: { critical?: string; warning?: string }[] = [
    judgeEndOfSupport(state, now),
    judgeWaiting(state, automaticSince !== null),
    isAutomaticFailing ? { warning: `Automatic updates have not worked for ${daysWithoutSuccess} days` } : {},
    isRestartLate ? { warning: `Restart needed for over ${daysUntilRestart} days` } : {},
  ];
  const criticals = found.flatMap(({ critical }) => critical ?? []);
  const reasons = [...criticals, ...found.flatMap(({ warning }) => warning ?? [])];
  if (criticals.length > 0) return { urgency: 'critical', reasons };
  if (reasons.length > 0) return { urgency: 'warning', reasons };
  const isSupportUnknown = supportEnds === null && !canLackSupportEnd;
  if (
    securityCount === null ||
    otherCount === null ||
    restartNeeded === null ||
    isSupportUnknown ||
    areListsOld(state, now)
  ) {
    return { urgency: 'unknown', reasons };
  }
  return { urgency: securityCount + otherCount > 0 || restartNeeded ? 'waiting' : 'none', reasons };
}
