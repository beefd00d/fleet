import { isProxmoxNode } from '../../../shared';
import { Evidence, makeId, showText, type Judge, type ObservedItem } from '../observation';

const millisecondsPerDay = 86_400_000;
const daysWithAutomatic = 2;
const daysWithoutAutomatic = 7;
const daysUntilCritical = 30;
const daysWithoutSuccess = 3;
const daysUntilRestart = 7;
const daysBeforeEndOfSupport = 90;

const daysBetween = (first: Date, second: Date) => (second.getTime() - first.getTime()) / millisecondsPerDay;

export const judgeSecurityUpdates: Judge = (subject) => {
  const { updates, now, automaticUpdatesWanted } = subject;
  const evidence = new Evidence(subject);
  const waiting = evidence.readIfPresent('updates.waiting');
  // Only the table knows since when an update waits.
  if (waiting === 'absent' || waiting === 'missing' || !updates) return null;
  const security = updates.packages.filter(({ isSecurity }) => isSecurity);
  const longest = Math.max(0, ...security.map(({ firstSeenAt }) => daysBetween(new Date(firstSeenAt), now)));
  const limit = automaticUpdatesWanted ? daysWithAutomatic : daysWithoutAutomatic;
  if (longest <= limit) return evidence.found([]);
  const isCritical = longest > daysUntilCritical;
  const names = security.map(({ name }) => showText(name));
  return evidence.found([
    {
      id: makeId('security'),
      // Not the number of updates, because every new one would be another finding.
      value: `Waiting for over ${isCritical ? daysUntilCritical : limit} days`,
      expected: 'Installed',
      severity: isCritical ? 'critical' : 'warning',
      meaning: `Known holes stay open on this machine. ${automaticUpdatesWanted ? 'Automatic updates should have closed them. ' : ''}Waiting: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}.`,
    },
  ]);
};

export const judgeAutomaticUpdates: Judge = (subject) => {
  const { automaticUpdatesWanted, roleCode, machine, updates, now } = subject;
  // Fleet turns them on only for machines that it manages, and never on a node, which has a command of its own for updates.
  if (!automaticUpdatesWanted || isProxmoxNode(roleCode) || (machine.manageLevel !== 'manage' && !machine.isCentral)) {
    return null;
  }
  const evidence = new Evidence(subject);
  const settings = evidence.read('services.automatic_updates');
  const items: ObservedItem[] = [];
  const add = (id: string, value: string, expected: string) =>
    items.push({
      id: makeId('automatic', id),
      value,
      expected,
      severity: 'warning',
      meaning: 'Security updates are then not installed by themselves.',
    });
  if (settings) {
    const timer = settings.units['apt-daily-upgrade.timer'];
    if (!settings.turned_on) add('on', 'Turned off', 'Turned on');
    else if (!timer?.running || !timer.starts_at_boot) add('timer', 'Their timer does not run', 'Runs');
  }
  const { lastAutoRunAt, lastAutoSuccessAt } = updates ?? {};
  // A machine that has not run them yet can be new.
  if (items.length === 0 && lastAutoRunAt) {
    const since = lastAutoSuccessAt ?? null;
    if (since === null || daysBetween(since, now) > daysWithoutSuccess) {
      add('result', `No success for ${daysWithoutSuccess} days`, 'Every day');
    }
  }
  return evidence.found(items);
};

export const judgeRestart: Judge = (subject) => {
  const { updates, now } = subject;
  const evidence = new Evidence(subject);
  const restart = evidence.readIfPresent('updates.restart');
  if (restart === 'absent' || restart === 'missing' || !updates) return null;
  const { restartNeeded, restartNeededSince, restartReasons } = updates;
  const isLate =
    restartNeeded && restartNeededSince !== null && daysBetween(restartNeededSince, now) > daysUntilRestart;
  if (!isLate) return evidence.found([]);
  return evidence.found([
    {
      id: makeId('restart'),
      value: `Needed for over ${daysUntilRestart} days`,
      expected: 'Not needed',
      severity: 'warning',
      meaning: `Updates that are installed already do not work before a restart${restartReasons.length > 0 ? `: ${showText(restartReasons.slice(0, 10).join(', '))}` : ''}.`,
    },
  ]);
};

export const judgeSupport: Judge = (subject) => {
  const { updates, now } = subject;
  if (!updates?.supportEnds) return null;
  const evidence = new Evidence(subject);
  const days = daysBetween(now, new Date(`${updates.supportEnds}T23:59:59Z`));
  if (days > daysBeforeEndOfSupport) return evidence.found([]);
  const isOver = days < 0;
  return evidence.found([
    {
      id: makeId('support'),
      value: `${isOver ? 'Ended' : 'Ends'} on ${updates.supportEnds}`,
      expected: 'Supported',
      severity: isOver ? 'critical' : 'warning',
      meaning:
        'The maker of the system closes no more holes after that. Set up a new machine with a newer system and move over.',
    },
  ]);
};
