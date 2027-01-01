import {
  centralTag,
  isProxmoxNode,
  serverTag,
  type AuditCheckName,
  type AuditValue,
  type CheckKey,
} from '../../../shared';
import { Evidence, makeId, notThere, showText, type Judge, type ObservedItem } from '../observation';

const millisecondsPerDay = 86_400_000;
const warning = 'warning' as const;

const problemOf = (id: string, value: string, expected: string, meaning: string): ObservedItem => ({
  id,
  value,
  expected,
  severity: warning,
  meaning,
});

type UnitCheck = Extract<AuditCheckName, 'services.fail2ban' | 'services.docker' | 'services.pulse_agent'>;

/** For a program that not every machine has. Once it was there, it must not go away. */
const judgeUnit =
  (key: CheckKey, name: UnitCheck, meaning: string): Judge =>
  (subject) => {
    const evidence = new Evidence(subject);
    const unit = evidence.readIfPresent(name);
    if (unit === 'missing') return notThere(name, unit);
    if (unit === 'absent') {
      if (!subject.wasThere(key)) return null;
      return evidence.found([problemOf(makeId('unit', 'there'), 'Not installed any more', 'Installed', meaning)]);
    }
    // Whether it is there is not known, and it may never have been.
    if (!unit) return subject.wasThere(key) ? evidence.found([]) : null;
    return evidence.found(describeUnit(unit, meaning));
  };

const describeUnit = (
  { running, starts_at_boot: startsAtBoot, active_state: state }: AuditValue<UnitCheck>,
  meaning: string,
): ObservedItem[] => [
  ...(running ? [] : [problemOf(makeId('unit', 'running'), `Does not run (${showText(state)})`, 'Runs', meaning)]),
  ...(startsAtBoot
    ? []
    : [problemOf(makeId('unit', 'boot'), 'Does not start with the machine', 'Starts with the machine', meaning)]),
];

export const judgeFail2ban = judgeUnit(
  'services_fail2ban',
  'services.fail2ban',
  'It shuts out those who guess logins again and again.',
);
export const judgeDocker = judgeUnit('services_docker', 'services.docker', 'All containers of this machine need it.');
export const judgePulseAgent = judgeUnit(
  'services_pulse_agent',
  'services.pulse_agent',
  'Without it Fleet does not see how busy the machine is.',
);

export const judgeJournal: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const storage = evidence.read('services.journal_storage');
  const meaning = 'After a crash or restart nothing is left that says what happened before.';
  return evidence.found(
    storage && !storage.persistent ? [problemOf(makeId('journal'), 'Only in memory', 'On the disk', meaning)] : [],
  );
};

export const judgeClock: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const clock = evidence.read('services.clock');
  const program = evidence.readIfPresent('services.time_sync');
  const meaning = 'With a wrong clock certificates and logins fail, and the times in logs are wrong.';
  const items: ObservedItem[] = [];
  if (clock && !clock.synchronized) {
    items.push(problemOf(makeId('clock', 'right'), 'Not compared with other clocks', 'Synchronized', meaning));
  }
  if (program === 'absent')
    items.push(problemOf(makeId('unit', 'there'), 'No program keeps it right', 'One runs', meaning));
  else if (program === 'missing') evidence.read('services.time_sync');
  else if (program) items.push(...describeUnit(program, meaning));
  return evidence.found(items);
};

export const judgeHostname: Judge = (subject) => {
  const { name } = subject.machine;
  if (name === null) return null;
  const evidence = new Evidence(subject);
  const hostname = evidence.read('system.hostname');
  const isRight = (found: string) => found.split('.')[0]?.toLowerCase() === name;
  const meaning =
    'Logs and other machines show another name than Fleet, so it is easy to take one machine for another.';
  const items: ObservedItem[] = [];
  if (hostname && !isRight(hostname.running)) {
    items.push(problemOf(makeId('hostname', 'running'), showText(hostname.running), name, meaning));
  } else if (hostname && !isRight(hostname.configured)) {
    const value = `${showText(hostname.configured)} after the next restart`;
    items.push(problemOf(makeId('hostname', 'configured'), value, name, meaning));
  }
  return evidence.found(items);
};

export const judgeRestoreProgram: Judge = (subject) => {
  // Fleet does not close SSH on a node with UFW, so it has another way back.
  if (isProxmoxNode(subject.roleCode)) return null;
  const evidence = new Evidence(subject);
  const program = evidence.read('recovery.fleet_restore_ssh');
  // The lockdown installs it, and a setup at home leaves that out on purpose. It has to be there once SSH was closed.
  if (program?.present === false && subject.machine.hosting === 'home') {
    const lockdown = evidence.read('recovery.lockdown');
    if (lockdown?.locked_down === false) return null;
  }
  const items: ObservedItem[] = [];
  const add = (id: string, value: string, expected: string, meaning: string) =>
    items.push({ ...problemOf(makeId('program', id), value, expected, meaning), severity: 'notice' });
  if (program && !program.present) {
    add(
      'there',
      'Not there',
      'There',
      'It is the way back in from the console when SSH is closed and Tailscale fails.',
    );
  } else if (program) {
    const { sha256, owner } = program;
    if (subject.restoreProgramHash && sha256 !== subject.restoreProgramHash) {
      add(
        'content',
        `Another content: ${showText(sha256?.slice(0, 16) ?? 'unknown')}`,
        `As in this version of Fleet: ${subject.restoreProgramHash.slice(0, 16)}`,
        'It is from another version of Fleet, or somebody changed it. It runs as root when you need it most.',
      );
    }
    if (owner !== undefined && owner !== 'root') {
      add('owner', `Belongs to ${showText(owner)}`, 'Belongs to root', 'This user can change what runs as root.');
    }
  }
  return evidence.found(items);
};

const isExpectedOnTailnet = ({ machine }: { machine: { tailnetName: string | null } }) => machine.tailnetName !== null;

export const judgeTailscaleConnection: Judge = (subject) => {
  if (!isExpectedOnTailnet(subject)) return null;
  const evidence = new Evidence(subject);
  const meaning = 'Fleet and you reach this machine only over Tailscale once public SSH is closed.';
  const service = evidence.readIfPresent('tailscale.service');
  if (service === 'absent') {
    return evidence.found([problemOf(makeId('unit', 'there'), 'Not installed any more', 'Installed', meaning)]);
  }
  if (service === 'missing') evidence.read('tailscale.service');
  const items = service && service !== 'missing' ? describeUnit(service, meaning) : [];
  if (items.some(({ id }) => id === makeId('unit', 'running'))) return evidence.found(items);
  const connection = evidence.read('tailscale.connection');
  if (connection && !connection.connected) {
    items.push(problemOf(makeId('connected'), showText(connection.state), 'Connected', meaning));
  }
  return evidence.found(items);
};

export const judgeTailscaleSsh: Judge = (subject) => {
  // On a node its own SSH server needs port 22 of the tailnet address.
  if (!isExpectedOnTailnet(subject) || isProxmoxNode(subject.roleCode)) return null;
  const evidence = new Evidence(subject);
  const ssh = evidence.read('tailscale.ssh');
  const meaning = 'It is the way in for you when the SSH server of the machine does not work.';
  return evidence.found(ssh && !ssh.on ? [problemOf(makeId('ssh'), 'Off', 'On', meaning)] : []);
};

export const judgeTailscaleTag: Judge = (subject) => {
  if (!isExpectedOnTailnet(subject)) return null;
  const evidence = new Evidence(subject);
  const connection = evidence.read('tailscale.connection');
  const tag = subject.machine.isCentral ? centralTag : serverTag;
  const meaning = 'The rules of your tailnet go by the tag. Without it Fleet may be shut out, or others let in.';
  const found = connection && showText(connection.tags.join(', ') || 'No tag');
  return evidence.found(
    connection && !connection.tags.includes(tag) ? [problemOf(makeId('tag'), found ?? '', tag, meaning)] : [],
  );
};

const keyWarningDays = 14;

export const judgeTailscaleKey: Judge = (subject) => {
  if (!isExpectedOnTailnet(subject)) return null;
  const evidence = new Evidence(subject);
  const connection = evidence.read('tailscale.connection');
  const expiresAt = connection?.key_expires_at ? new Date(connection.key_expires_at) : null;
  // While it is not connected, Tailscale does not say when the key expires.
  if (!expiresAt) return { ...evidence.found([]), cannotTell: () => connection?.connected === false };
  if (Number.isNaN(expiresAt.getTime())) {
    evidence.problems.push('tailscale.connection: the time at which the key expires has an unknown form');
    return evidence.found([]);
  }
  const isSoon = expiresAt.getTime() - subject.now.getTime() < keyWarningDays * millisecondsPerDay;
  const day = expiresAt.toISOString().slice(0, 10);
  const value = `${expiresAt <= subject.now ? 'Expired' : 'Expires'} on ${day}`;
  const meaning = 'The machine leaves the tailnet then. Turn off the expiry of its key in the Tailscale admin console.';
  return evidence.found(isSoon ? [problemOf(makeId('key'), value, 'Does not expire', meaning)] : []);
};
