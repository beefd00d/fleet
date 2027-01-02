import { isProxmoxNode } from '../../../shared';
import { identifySystem } from '../../updatesOfMachines/systemSupport';
import { areListsOld, findUpdateProblems } from '../../updatesOfMachines/updateUrgency';
import { Evidence, makeId, showText, type Judge, type ObservedItem, type Subject } from '../observation';

const mostNames = 10;

/** How what was cut off gets finished. The button of Fleet is not for its own machine and not for a node. */
function describeRepair({ machine, roleCode }: Subject): string {
  if (isProxmoxNode(roleCode)) return 'Run "dpkg --configure -a" on the node.';
  return machine.isCentral
    ? 'On the machine, run "sudo fleet-audit --ssh-after-load". If it says "closed", or if public SSH is open anyway, run "sudo dpkg --configure -a".'
    : '"Install all updates" finishes it.';
}

/** The same rules as on the page Updates, so that the two never disagree. */
const findProblems = ({ updates, automaticUpdatesSince: automaticSince, now }: Subject) =>
  updates ? findUpdateProblems(updates, { automaticSince, now }) : null;

const toItems = (
  problem: { severity: ObservedItem['severity']; text: string } | null | undefined,
  { id, expected, meaning }: Pick<ObservedItem, 'id' | 'expected' | 'meaning'>,
): ObservedItem[] => (problem ? [{ id, value: problem.text, severity: problem.severity, expected, meaning }] : []);

export const judgeSecurityUpdates: Judge = (subject) => {
  const { updates, now } = subject;
  const evidence = new Evidence(subject);
  const waiting = evidence.readIfPresent('updates.waiting');
  // Only the table knows since when an update waits.
  if (waiting === 'absent' || waiting === 'missing') return evidence.notThere('updates.waiting', waiting);
  if (!updates) return null;
  if (areListsOld(updates, now)) {
    evidence.problems.push(
      'The package lists on this machine are outdated, so it is unknown which updates are available',
    );
  }
  const names = updates.packages.filter(({ isSecurity }) => isSecurity).map(({ name }) => showText(name));
  const rest = names.length > mostNames ? ` and ${names.length - mostNames} more` : '';
  const unfinished = evidence.readIfPresent('updates.unfinished');
  const cutOff = unfinished !== 'absent' && unfinished !== 'missing' && unfinished?.is_cut_off ? unfinished : null;
  const left = cutOff?.packages.slice(0, mostNames).map(showText).join(', ');
  return evidence.found([
    ...toItems(findProblems(subject)?.waiting, {
      id: makeId('security'),
      expected: 'Installed',
      meaning: `Known vulnerabilities stay open on this machine. Waiting: ${names.slice(0, mostNames).join(', ')}${rest}.`,
    }),
    ...toItems(cutOff && { severity: 'warning', text: 'An installation of packages was cut off' }, {
      id: makeId('unfinished'),
      expected: 'Finished',
      meaning: `It can stop the automatic updates without a message. ${describeRepair(subject)}${left ? ` Not finished: ${left}.` : ''}`,
    }),
  ]);
};

export const judgeAutomaticUpdates: Judge = (subject) => {
  if (!subject.automaticUpdatesSince) return null;
  const evidence = new Evidence(subject);
  const settings = evidence.read('services.automatic_updates');
  const meaning = 'Security updates are then not installed automatically.';
  const add = (id: string, value: string, expected: string): ObservedItem[] => [
    { id: makeId('automatic', id), value, expected, severity: 'warning', meaning },
  ];
  if (settings && !settings.turned_on) return evidence.found(add('on', 'Turned off', 'Turned on'));
  const timer = settings?.units['apt-daily-upgrade.timer'];
  if (settings && !(timer?.running && timer.starts_at_boot)) {
    return evidence.found(add('timer', 'Their timer does not run', 'Runs'));
  }
  return evidence.found(
    toItems(findProblems(subject)?.automatic, { id: makeId('automatic', 'result'), expected: 'Every day', meaning }),
  );
};

export const judgeRestart: Judge = (subject) => {
  const { updates } = subject;
  const evidence = new Evidence(subject);
  const restart = evidence.readIfPresent('updates.restart');
  if (restart === 'absent' || restart === 'missing') return evidence.notThere('updates.restart', restart);
  if (!updates) return null;
  const reasons = showText(updates.restartReasons.slice(0, mostNames).join(', '));
  return evidence.found(
    toItems(findProblems(subject)?.restart, {
      id: makeId('restart'),
      expected: 'Not needed',
      meaning: `Updates that are already installed take effect only after a restart${reasons ? `: ${reasons}` : ''}.`,
    }),
  );
};

export const judgeSupport: Judge = (subject) => {
  const { updates, audit, roleCode } = subject;
  if (!updates?.supportEnds) {
    const { id, versionId } = 'sections' in audit ? identifySystem(audit) : { id: null, versionId: null };
    const isIdentified = id !== null && versionId !== null && (!isProxmoxNode(roleCode) || id === 'proxmox');
    // Nobody has said yet when the support of some systems ends, such as the newest one.
    return isIdentified ? null : { notThere: 'The machine does not report which system it runs' };
  }
  const evidence = new Evidence(subject);
  // Without its own answer a node looks like the Debian that it is made of, whose support ends on another day.
  if ('sections' in audit && isProxmoxNode(roleCode)) evidence.read('proxmox.node');
  return evidence.found(
    toItems(findProblems(subject)?.support, {
      id: makeId('support'),
      expected: 'Supported',
      meaning:
        'After that, the system no longer gets security fixes. Set up a new machine with a newer system and move to it.',
    }),
  );
};
