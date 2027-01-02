import {
  centralTag,
  formatBytes,
  isProxmoxNode,
  readAuditCheck,
  serverTag,
  type AuditCheckName,
  type AuditValue,
  type CheckKey,
} from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { Evidence, makeId, showText, type Judge, type ObservedItem, type Subject } from '../observation';

const millisecondsPerDay = 86_400_000;
const warning = 'warning' as const;

const problemOf = (id: string, value: string, expected: string, meaning: string): ObservedItem => ({
  id,
  value,
  expected,
  severity: warning,
  meaning,
});

type UnitCheck = Extract<
  AuditCheckName,
  'services.fail2ban' | 'services.docker' | 'services.pulse_agent' | 'services.vlagent' | 'services.journal_upload'
>;
type ItemsReader = (evidence: Evidence) => ObservedItem[];

/** For a program that not every machine has. Once it was there, it must not go away. `readMore` is asked only where it is there. */
const judgeUnit =
  (key: CheckKey, name: UnitCheck, meaning: string, readMore: ItemsReader = () => []): Judge =>
  (subject) => {
    const evidence = new Evidence(subject);
    const unit = evidence.readIfPresent(name);
    if (unit === 'missing') return evidence.notThere(name, unit);
    if (unit === 'absent') {
      if (!subject.wasThere(key)) return null;
      return evidence.found([problemOf(makeId('unit', 'there'), 'Not installed any more', 'Installed', meaning)]);
    }
    // Whether it is there is not known, and it may never have been.
    if (!unit) return subject.wasThere(key) ? evidence.found([]) : null;
    return evidence.found([...describeUnit(unit, meaning), ...readMore(evidence)]);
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
  'It blocks addresses that keep guessing logins.',
);
export const judgeDocker = judgeUnit('services_docker', 'services.docker', 'All containers on this machine need it.');
export const judgePulseAgent = judgeUnit(
  'services_pulse_agent',
  'services.pulse_agent',
  'Without it, Fleet cannot see how busy the machine is.',
);

/** What was lost does not come back, so a finding about it ends by itself. */
const lossShownDays = 7;

const isRecent = (moment: string | null, now: Date): moment is string =>
  moment !== null && now.getTime() - Date.parse(moment) < lossShownDays * millisecondsPerDay;

/** A loss on another day is news again. */
const dayOf = (moment: string) => moment.slice(0, 10);

/** Every loss also has a `state`, so another way to write its time is no other finding. */
const showMoment = (moment: string) => formatMoment(new Date(moment));

/** `fleet-logs` looks every 5 minutes. */
const longestTimeWithoutLook = 30 * 60_000;
const longestWait = 60 * 60_000;

/** Both moments are of the clock of the machine. */
const isOlderThan = (milliseconds: number, moment: string | null, seenAt: Date) =>
  moment === null || seenAt.getTime() - Date.parse(moment) > milliseconds;

const readDelivery = (evidence: Evidence) => {
  const answer = evidence.readIfPresent('services.log_delivery');
  return { answer, delivery: answer === 'absent' || answer === 'missing' ? null : answer };
};

const readLogLosses: ItemsReader = (evidence) => {
  const { audit, logServers, now, sameMachineId } = evidence.subject;
  const { answer, delivery } = readDelivery(evidence);
  const seenAt = 'sections' in audit && audit.generated_at ? new Date(audit.generated_at) : now;
  const items: ObservedItem[] = [];
  if (sameMachineId.length > 0) {
    const meaning =
      'Fleet cannot tell the logs of the two machines apart. This happens when a virtual machine is copied. "Two machines with one ID" in the guide about log servers explains how to give one of them a new ID.';
    const value = `The same /etc/machine-id as ${showText(sameMachineId.join(', '))}`;
    items.push(problemOf(makeId('machine-id'), value, 'One of its own', meaning));
  }
  // vlagent is there, or nobody would ask.
  if (answer === 'absent' || (delivery && isOlderThan(longestTimeWithoutLook, delivery.answered_at, seenAt))) {
    const meaning =
      'Lines could be lost without Fleet noticing. On the machine, "systemctl status fleet-log-sign.timer fleet-log-sign.service vlagent" shows why.';
    const value = delivery?.answered_at
      ? `Nothing known since ${showMoment(delivery.answered_at)}`
      : 'Nothing is known about it';
    items.push({ ...problemOf(makeId('look'), value, 'Looked at every 5 minutes', meaning), state: 'silent' });
  }
  if (!delivery) return items;
  if (logServers !== null) {
    const expected = logServers.map(({ address, port }) => `http://${address}:${port}`).sort();
    const actual = delivery.servers.map(({ address }) => address).sort();
    if (actual.join() !== expected.join()) {
      const meaning =
        'Use "Send from all machines" in Settings > Integrations. Lines that wait on the machine are kept.';
      const value = `Sends to ${showText(actual.join(' and ') || 'no server')}`;
      items.push(problemOf(makeId('servers'), value, expected.join(' and ') || 'No log server', meaning));
    }
  }
  for (const server of delivery.servers) {
    const { address, overflow_bytes: bytes, overflow_at: fullAt, refused_at: refusedAt, waiting_since: since } = server;
    if (since !== null && isOlderThan(longestWait, since, seenAt)) {
      const meaning = `The machine keeps them and sends them later. When more than ${formatBytes(delivery.buffer_bytes ?? 0)} wait, the oldest are deleted.`;
      const value = `Logs for ${showText(address)} wait since ${showMoment(since)}`;
      items.push({ ...problemOf(makeId('waiting', address), value, 'Every line arrives', meaning), state: 'waiting' });
    }
    if (isRecent(fullAt, now)) {
      const meaning =
        'The server was down for so long that the buffer on the machine was full. The oldest lines were deleted.';
      const value = `${formatBytes(bytes)} of logs never got to ${showText(address)}, last on ${showMoment(fullAt)}`;
      items.push({
        ...problemOf(makeId('overflow', address), value, 'Every line arrives', meaning),
        state: dayOf(fullAt),
      });
    }
    if (isRecent(refusedAt, now)) {
      const meaning = "Something other than Fleet's log server responded at that address, so the lines were discarded.";
      const value = `${showText(address)} refused logs for good, last on ${showMoment(refusedAt)}`;
      items.push({
        ...problemOf(makeId('refused', address), value, 'Every line arrives', meaning),
        state: dayOf(refusedAt),
      });
    }
  }
  return items;
};

const readJournalLosses: ItemsReader = (evidence) => {
  const { now } = evidence.subject;
  const { delivery } = readDelivery(evidence);
  if (!delivery) return [];
  const { journal_gap_at: gapAt, suppressed_at: suppressedAt, suppressed_lines: lines } = delivery;
  const { clock_wrong_at: clockWrongAt, clock_ahead_seconds: aheadSeconds } = delivery;
  const items: ObservedItem[] = [];
  if (isRecent(gapAt, now)) {
    const meaning =
      'The journal lost lines that were not sent yet. Either nothing accepted them for too long and the journal keeps at most 1 GB, or the disk was full and the journal could not store them.';
    const value = `Lines were lost before they were sent, last seen on ${showMoment(gapAt)}`;
    items.push({ ...problemOf(makeId('gap'), value, 'None', meaning), state: dayOf(gapAt) });
  }
  if (isRecent(clockWrongAt, now) && aheadSeconds !== null) {
    const hours = Math.round(Math.abs(aheadSeconds) / 3600);
    const meaning =
      'Log servers discard lines that are dated later than tomorrow (UTC) or older than 30 days, and they keep the others with the wrong time. Lines that arrived before the clock was corrected keep the wrong time.';
    const value = `The clock was ${hours} ${hours === 1 ? 'hour' : 'hours'} ${aheadSeconds > 0 ? 'ahead of' : 'behind'} the log servers, last seen on ${showMoment(clockWrongAt)}`;
    items.push({ ...problemOf(makeId('clock'), value, 'The same time', meaning), state: dayOf(clockWrongAt) });
  }
  if (isRecent(suppressedAt, now)) {
    const source = showText(delivery.suppressed_from ?? 'a service');
    const meaning =
      'It wrote so much in a short time that the journal refused the rest. Find out why it writes that much.';
    const value = `${lines} lines refused so far, last from ${source} on ${showMoment(suppressedAt)}`;
    items.push({ ...problemOf(makeId('suppressed'), value, 'None', meaning), severity: 'notice', state: 'lost' });
  }
  return items;
};

export const judgeVlagent = judgeUnit(
  'services_vlagent',
  'services.vlagent',
  'Without it, no logs from this machine reach the log servers.',
  readLogLosses,
);
export const judgeJournalUpload = judgeUnit(
  'services_journal_upload',
  'services.journal_upload',
  'Without it, the lines stay on this machine, and the oldest are deleted when the journal is full.',
  readJournalLosses,
);

export const judgeJournal: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const storage = evidence.read('services.journal_storage');
  const meaning = 'After a crash or restart, there is no record of what happened before.';
  return evidence.found(
    storage && !storage.persistent ? [problemOf(makeId('journal'), 'Only in memory', 'On the disk', meaning)] : [],
  );
};

/** The system compares its clock only once the network is up, and asks again after some minutes when the first servers do not respond. */
const longestFirstSynchronization = 10 * 60_000;

/** Both moments are of the clock of the machine. */
function hasJustStarted({ audit }: Subject): boolean {
  const start = 'sections' in audit ? readAuditCheck(audit, 'system.last_start') : null;
  if (!('sections' in audit) || !audit.generated_at || start?.status !== 'known') return false;
  const age = Date.parse(audit.generated_at) - Date.parse(start.value.started_at);
  return age >= 0 && age < longestFirstSynchronization;
}

export const judgeClock: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const clock = evidence.read('services.clock');
  const program = evidence.readIfPresent('services.time_sync');
  const meaning = 'If the clock is wrong, certificates and logins fail, and the times in logs are wrong.';
  const items: ObservedItem[] = [];
  const rightId = makeId('clock', 'right');
  const isTooEarly = clock?.synchronized === false && hasJustStarted(subject);
  if (clock && !clock.synchronized && !isTooEarly) {
    items.push(problemOf(rightId, 'Not compared with other clocks', 'Synchronized', meaning));
  }
  if (program === 'absent')
    items.push(problemOf(makeId('unit', 'there'), 'No program keeps it right', 'One runs', meaning));
  else if (program === 'missing') evidence.read('services.time_sync');
  else if (program) items.push(...describeUnit(program, meaning));
  return {
    ...evidence.found(
      items,
      isTooEarly
        ? 'The machine has just started, so its clock may not be synchronized yet. The next check shows it'
        : null,
    ),
    cannotTell: ({ id }) => isTooEarly && id === rightId,
  };
};

export const judgeHostname: Judge = (subject) => {
  const { name } = subject.machine;
  if (name === null) return null;
  const evidence = new Evidence(subject);
  const hostname = evidence.read('system.hostname');
  const isRight = (found: string) => found.split('.')[0]?.toLowerCase() === name;
  const meaning = 'Logs and other machines show a different name than Fleet, so it is easy to confuse machines.';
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
  // The lockdown installs it, and a setup at home leaves that out on purpose. It has to be there once SSH was closed. The machine alone is
  // no proof that it never was: whoever breaks in could take away the program and the mark.
  if (program?.present === false && (subject.machine.hosting === 'home' || subject.publicSsh === 'never_closed')) {
    const lockdown = evidence.read('recovery.lockdown');
    if (lockdown?.locked_down === false) return null;
  }
  const items: ObservedItem[] = [];
  const add = (id: string, value: string, expected: string, meaning: string) =>
    items.push({ ...problemOf(makeId('program', id), value, expected, meaning), severity: 'notice' });
  if (program && !program.present) {
    add('there', 'Not there', 'There', 'It lets you back in from the console when SSH is closed and Tailscale fails.');
  } else if (program) {
    const { sha256, owner } = program;
    if (subject.restoreProgramHash && sha256 !== subject.restoreProgramHash) {
      add(
        'content',
        `Another content: ${showText(sha256?.slice(0, 16) ?? 'unknown')}`,
        `As in this version of Fleet: ${subject.restoreProgramHash.slice(0, 16)}`,
        'It is from another version of Fleet, or someone changed it. It runs as root when you need it most.',
      );
    }
    if (owner !== undefined && owner !== 'root') {
      add('owner', `Belongs to ${showText(owner)}`, 'Belongs to root', 'This user can change what runs as root.');
    }
  }
  return evidence.found(items);
};

/** Only when a check missed something: a new version alone is no reason to touch every machine. */
export const judgeAuditProgram: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const { audit, machine, oldAudit, missedByOldAudit } = subject;
  if (!('sections' in audit)) evidence.addProblem(audit.problem);
  if (!oldAudit || missedByOldAudit.size === 0) return evidence.found([]);
  const advice = machine.isCentral
    ? 'Run install.sh again for the Fleet host. Settings > Updates shows the command'
    : 'Press "Fix it", or run the setup of this machine again';
  return evidence.found([
    problemOf(
      makeId('program'),
      `Version ${showText(oldAudit.version)}`,
      `Version ${oldAudit.wanted}`,
      `Some checks of this machine cannot run until it is updated. ${advice}.`,
    ),
  ]);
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
  const meaning = "It is your way in when the machine's SSH server does not work.";
  return evidence.found(ssh && !ssh.on ? [problemOf(makeId('ssh'), 'Off', 'On', meaning)] : []);
};

export const judgeTailscaleTag: Judge = (subject) => {
  if (!isExpectedOnTailnet(subject)) return null;
  const evidence = new Evidence(subject);
  const connection = evidence.read('tailscale.connection');
  const tag = subject.machine.isCentral ? centralTag : serverTag;
  const meaning = "Your tailnet's rules depend on the tag. Without it, Fleet may be locked out, or others let in.";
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
  const meaning = 'The machine then leaves the tailnet. Turn off key expiry for it in the Tailscale admin console.';
  return evidence.found(isSoon ? [problemOf(makeId('key'), value, 'Does not expire', meaning)] : []);
};
