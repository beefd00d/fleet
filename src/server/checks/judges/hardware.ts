import {
  longestUnknownMilliseconds,
  shellQuote,
  type AuditCheckName,
  type AuditValue,
  type CheckKey,
  type hardwareCheckKeys,
} from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { correctedMemoryCounter, diskCounter, diskCounters, type Part } from '../../hardware/hardwareSnapshot';
import {
  Evidence,
  makeId,
  showText,
  type Judge,
  type Observation,
  type ObservedItem,
  type Subject,
} from '../observation';

// `value` goes into events and messages, and `meaning` into the daily summary, so neither ever has a serial number. The tab Hardware shows it
// beside the disk. `value` has no number that changes either, because another value is another finding.

const backupFirst = 'Check your backup first.';
const backupBeforeRepair =
  'Check your backup first. Do not run a repair such as fsck before that, because it can make the damage worse.';
const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const repeatedErrors = 3;
const wornPercent = 80;
const longestWithoutScrubDays = 35;
const dayMilliseconds = 24 * 60 * 60 * 1000;
/** A sensor that is not connected often shows a limit near zero, or 127 degrees. */
const plausibleLimit = { lowest: 40, highest: 125 };
/** The lower limit of most chips is only where the fan runs at full speed. That of an NVMe disk is the one that its maker warns at. */
const chipsWithUsefulLowerLimit = ['nvme'];
/** Inputs of a mainboard to which often nothing is connected. They then show any number. */
const looseInput = /^AUXTIN/;
/** A sensor beside its limit must not begin and end its finding every hour. */
const coolerByDegrees = 5;

type Message = AuditValue<'kernel.messages'>[number];
type Disk = AuditValue<'health.disks'>[number];

const at = (moment: string) => formatMoment(new Date(moment));
const times = (count: number) => (count === 1 ? 'once' : `${count} times`);
const describeMessage = ({ count, last_at: lastAt, last_message: message }: Message) =>
  `Seen ${times(count)} in 7 days, last ${at(lastAt)}: ${showText(message)}`;
const joinSentences = (...sentences: (string | null | undefined | false)[]) => sentences.filter(Boolean).join(' ');

/** Fleet saw the machine, but this part of the answer could not be read. */
const hasAnswered = ({ audit }: Subject) => 'sections' in audit;

/**
 * For a check with two sources: one that the machine had before and has not now is a problem for 90 days. After that it only says nothing
 * about the findings that came from it (`isGone`), so that they stay open without making the whole check unknown.
 */
function readAgain<Name extends AuditCheckName>(evidence: Evidence, name: Name) {
  const value = evidence.readIfPresent(name);
  const lastRead = value === 'absent' || value === 'missing' ? evidence.subject.hardware?.lastRead(name) : null;
  return { value: lastRead === 'lately' ? evidence.read(name) : value, isGone: Boolean(lastRead) };
}

/** A check that applies only where the machine has the thing, and that says nothing before the first answer. */
const judgeFrom =
  <Name extends AuditCheckName>(
    key: CheckKey,
    name: Name,
    judge: (value: AuditValue<Name>, evidence: Evidence, subject: Subject) => ReturnType<Judge>,
  ): Judge =>
  (subject) => {
    const evidence = new Evidence(subject);
    const value = evidence.readIfPresent(name);
    if (value === 'absent' || value === 'missing') return evidence.notThere(name, value);
    if (value === null) return subject.wasThere(key) || hasAnswered(subject) ? evidence.found([]) : null;
    return judge(value, evidence, subject);
  };

/** As `judgeFrom`, for a check with two sources. One that could not be read must not hide what the other says. */
const judgeFromEither =
  (
    key: CheckKey,
    names: readonly [AuditCheckName, AuditCheckName],
    judge: (evidence: Evidence, subject: Subject) => Observation | null,
  ): Judge =>
  (subject) => {
    const evidence = new Evidence(subject);
    if (!hasAnswered(subject)) {
      names.forEach((name) => evidence.readIfPresent(name));
      return subject.wasThere(key) ? evidence.found([]) : null;
    }
    const answers = names.map((name) => evidence.readIfPresent(name));
    const isGone = answers.every((answer) => answer === 'absent' || answer === 'missing');
    return isGone
      ? { notThere: `${names.join(' and ')} are not on this machine` }
      : judge(new Evidence(subject), subject);
  };

const silentId = (reference: string) => makeId('disk', reference, 'silent');
const goneId = (kind: Part['kind'], reference: string) => makeId(kind, reference, 'gone');

/**
 * Something is there that does not say which one it is, so nobody can say that the other one is gone. Gives the references of those that were
 * not found. Only about them nothing is known: as a problem of the whole check it would keep the findings of all others for ever.
 */
function noteUnclear(evidence: Evidence, kind: Part['kind']): string[] {
  const unclear = evidence.subject.hardware?.listParts(kind, 'unclear') ?? [];
  evidence.notes.push(
    ...unclear.map(({ name }) =>
      showText(
        `${name} was not found, but another ${kind} does not identify itself, so Fleet cannot tell whether it is gone`,
      ),
    ),
  );
  return unclear.map(({ reference }) => reference);
}

const describeMissing = (
  part: Part,
  title: string,
  severity: ObservedItem['severity'],
  text: string,
): ObservedItem => ({
  id: goneId(part.kind, part.reference),
  value: showText(`${title} is gone`),
  state: 'gone',
  expected: 'Still there',
  severity,
  meaning: joinSentences(severity === 'critical' && backupFirst, text, 'If you removed it yourself, this is expected.'),
});

const describeSpan = ({ since, until }: { since: string; until: string }) => `from ${at(since)} to ${at(until)}`;
const mostSpans = 3;
/** Which messages of the kernel nobody read, in sentences. */
function describeUnread({ hardware }: Subject): string[] {
  const { lost = [], after = null } = hardware?.unread ?? {};
  const [shown, last] = [lost.slice(0, mostSpans).map(describeSpan), lost.at(-1)];
  const more =
    lost.length > mostSpans && last ? `, and ${lost.length - mostSpans} more times until ${at(last.until)},` : '';
  return [
    ...(after ? [`The kernel messages after ${at(after)} have not been read yet`] : []),
    ...(shown.length > 0
      ? [
          `The kernel messages ${shown.join(' and ')}${more} were gone from the journal before Fleet read them, or are damaged`,
        ]
      : []),
  ];
}

/** An empty list where the machine has nothing to say about it. */
function readMessages(evidence: Evidence, ...kinds: Message['kind'][]): Message[] {
  const messages = evidence.readIfPresent('kernel.messages');
  if (!Array.isArray(messages)) return [];
  evidence.notes.push(...describeUnread(evidence.subject));
  if (kinds.some((kind) => evidence.subject.hardware?.unread.cut.includes(kind))) {
    evidence.problems.push('The kernel logged so many different messages that Fleet could not keep the oldest');
  }
  return messages.filter(({ kind }) => kinds.includes(kind));
}

const readOnlyId = (place: string) => makeId('read only', place);
const judgeReadOnly = judgeFrom('hardware_read_only', 'kernel.mounts', (mounts, evidence) => {
  const boot = evidence.readIfPresent('kernel.boot');
  const startedAt = boot && typeof boot === 'object' ? new Date(boot.started_at).getTime() : 0;
  // XFS, and ext4 in some versions of Linux, still say then that they can be written to, so only this message tells. Fleet forgets it when the
  // filesystem is mounted again. The names of devices hold until the next start. Without the messages the mounts alone still show a repair.
  const log = new Evidence(evidence.subject);
  const stopped = readMessages(log, 'filesystem_stopped').filter(
    ({ last_at: lastAt }) => new Date(lastAt).getTime() >= startedAt,
  );
  const notes = [...log.problems, ...log.notes].join('. ') || null;
  const found = evidence.found(
    mounts.flatMap((mount): ObservedItem[] => {
      const message = stopped.find(({ subject }) => subject === mount.device);
      const isSwitched = mount.is_read_only && mount.wanted_read_only === false;
      if (!mount.is_stopped && !message && !isSwitched) return [];
      return [
        {
          id: readOnlyId(mount.mount_point),
          value: showText(`${mount.mount_point} became read-only`),
          expected: 'Can be written to',
          severity: 'critical',
          meaning: joinSentences(
            backupBeforeRepair,
            'Programs cannot save anything there. A filesystem becomes read-only by itself after a disk error.',
            showText(`It is ${mount.type}${mount.device ? ` on ${mount.device}` : ''}.`),
            message && `The kernel reported this ${at(message.last_at)}: ${showText(message.last_message)}`,
          ),
        },
      ];
    }),
    notes && showText(notes),
  );
  const present = mounts.map(({ mount_point: place }) => readOnlyId(place));
  // A disk that died is often not mounted after a restart.
  return { ...found, cannotTell: ({ id }) => !present.includes(id) };
});

const describeResets = (message: Message): ObservedItem => ({
  id: makeId('disk reset', message.subject),
  value: showText(`${message.subject} did not answer repeatedly`),
  expected: 'Always answers',
  severity: 'warning',
  meaning: joinSentences(
    'The kernel had to wait for the disk or reconnect it. The cause is often a cable or the power supply, and sometimes the disk itself.',
    describeMessage(message),
  ),
});

/** The other checks only note it. Here it is a finding, because an error of a disk can be among them. */
function describeUnreadFinding(subject: Subject): ObservedItem[] {
  const { lost = [], isBehindForLong = false } = subject.hardware?.unread ?? {};
  if (lost.length === 0 && !isBehindForLong) return [];
  return [
    {
      id: makeId('messages', 'unread'),
      value: 'Some messages of the kernel were not read',
      expected: 'All of them',
      severity: 'warning',
      meaning: joinSentences(
        `${describeUnread(subject).join('. ')}. A disk error may be among them.`,
        'Check on the machine whether something logs a very large number of messages (journalctl -k), or whether the journal is damaged (journalctl --verify).',
      ),
    },
  ];
}

const judgeDiskMessages = judgeFrom('hardware_disk_errors', 'kernel.messages', (_, evidence, subject) =>
  evidence.found([
    ...describeUnreadFinding(subject),
    ...readMessages(evidence, 'disk_error', 'disk_reset')
      .filter(({ kind, count }) => kind === 'disk_error' || count >= repeatedErrors)
      .map((message): ObservedItem => {
        if (message.kind === 'disk_reset') return describeResets(message);
        const isRepeated = message.count >= repeatedErrors;
        const device = message.subject === 'unknown' ? 'a disk' : message.subject;
        return {
          id: makeId('disk error', message.subject),
          value: showText(`${isRepeated ? 'Repeated errors' : 'An error'} on ${device}`),
          expected: 'None',
          severity: isRepeated ? 'critical' : 'warning',
          meaning: joinSentences(
            backupFirst,
            "The kernel could not read or write something there. The cause can be the disk, its cable or the provider's storage.",
            describeMessage(message),
          ),
        };
      }),
  ]),
);
/** Fleet remembers the messages, so they alone do not show that the log is gone. */
const judgeDiskErrors: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const log = evidence.readIfPresent('kernel.log');
  return log === 'absent' || log === 'missing' ? evidence.notThere('kernel.log', log) : judgeDiskMessages(subject);
};

/** A counter that grows is told again only when it has one more digit, and not at each look. */
const sizeOf = (count: number) => (count === 0 ? 0 : String(count).length);

/** How bad the state of a filesystem is. One that is not here is worse than these. */
const harmOfStates: ReadonlyMap<string | null, number> = new Map([
  [null, 0],
  ['ONLINE', 0],
  ['DEGRADED', 1],
]);
const worstState = 2;

const filesystemId = (place: string) => makeId('filesystem', place);
const judgeFilesystems = judgeFrom(
  'hardware_filesystems',
  'kernel.filesystem_errors',
  (filesystems, evidence, { hardware }) => {
    const mounts = evidence.readIfPresent('kernel.mounts');
    const messages = readMessages(evidence, 'filesystem_error');
    const unclear = noteUnclear(evidence, 'pool');
    const counted = filesystems.filter(
      ({ errors, lost_files: lostFiles, type, state }) =>
        errors > 0 || lostFiles > 0 || (type === 'zfs' ? state !== 'ONLINE' : state !== null),
    );
    const isMounted = ({ subject }: Message) =>
      Array.isArray(mounts) && mounts.some(({ device }) => device === subject);
    const referenceOf = ({ type, name }: (typeof filesystems)[number]) =>
      type === 'zfs' ? (hardware?.referenceOf('pool', name) ?? name) : name;
    const create = (
      place: string,
      evidenceText: (string | null | false)[],
      { reference = place, ...rest }: Pick<ObservedItem, 'state' | 'harm' | 'isStateUnknown'> & { reference?: string },
    ): ObservedItem => ({
      id: filesystemId(reference),
      value: showText(`Errors on ${place}`),
      ...rest,
      expected: 'None',
      severity: 'critical',
      meaning: joinSentences(backupBeforeRepair, 'Files there may be damaged.', ...evidenceText),
    });
    const found = evidence.found([
      ...counted.map((filesystem) => {
        const { name, type, device, errors, last_error_at: lastAt, lost_files: lostFiles, state } = filesystem;
        const message = messages.find(({ subject }) => subject === device);
        return create(
          name,
          [
            showText(
              `The ${type} filesystem has counted ${countOf(errors, 'error')}${lastAt ? `, the last ${at(lastAt)}` : ''}.`,
            ),
            state !== null && state !== 'ONLINE' && showText(`Its state is ${state}.`),
            lostFiles > 0 && `It could not repair the data of ${lostFiles} files or parts of them.`,
            message ? describeMessage(message) : null,
          ],
          {
            reference: referenceOf(filesystem),
            state: `errors ${sizeOf(errors)}, lost files ${sizeOf(lostFiles)}, ${state ?? 'no state'}`,
            harm: {
              of: device ?? referenceOf(filesystem),
              numbers: [sizeOf(errors), sizeOf(lostFiles), harmOfStates.get(state) ?? worstState],
            },
          },
        );
      }),
      // XFS has no counter, so its messages are all that there is. A filesystem that is not mounted shows its counter no more.
      ...messages
        .filter(({ subject }) => !counted.some(({ device }) => device === subject))
        .sort((first, second) => Number(isMounted(second)) - Number(isMounted(first)))
        .map((message) => {
          const place = hardware?.placeOf(message.subject) ?? message.subject;
          if (Array.isArray(mounts) && !isMounted(message)) {
            const text = showText(`${message.subject} is not mounted now.`);
            return create(place, [text, describeMessage(message)], { state: 'not mounted', isStateUnknown: true });
          }
          const isCounterZero = filesystems.some(({ device }) => device === message.subject);
          return create(place, [describeMessage(message)], {
            state: 'errors',
            ...(isCounterZero
              ? { harm: { of: message.subject, numbers: [0, 0, 0] } }
              : { isStateUnknown: evidence.problems.length > 0 }),
          });
        }),
      ...(hardware?.listParts('pool', 'missing') ?? []).map((part) =>
        describeMissing(
          part,
          part.name,
          'critical',
          'This ZFS pool was there before. Its data is currently inaccessible.',
        ),
      ),
    ]);
    const present = [
      ...filesystems.map(referenceOf),
      ...(Array.isArray(mounts) ? mounts.map(({ mount_point: place }) => place) : []),
    ].map(filesystemId);
    const isMountPoint = (id: string) => id.startsWith(filesystemId('/')) && !id.startsWith(filesystemId('/dev/'));
    const unclearIds = unclear.flatMap((reference) => [filesystemId(reference), goneId('pool', reference)]);
    return {
      ...found,
      cannotTell: ({ id }) => unclearIds.includes(id) || (isMountPoint(id) && !present.includes(id)),
    };
  },
);

const describePart = (subject: string) => (subject === 'memory' ? 'the memory' : 'the processor');

const memorySources = ['kernel.log', 'kernel.memory_errors'] as const;
const judgeMemory = judgeFromEither('hardware_memory', memorySources, (evidence, { hardware, wasThere }) => {
  const { value: counters, isGone } = readAgain(evidence, 'kernel.memory_errors');
  const uncorrected = readMessages(evidence, 'hardware_uncorrected');
  const corrected = readMessages(evidence, 'hardware_corrected');
  const counted = counters && typeof counters === 'object' ? counters : null;
  // Without memory that reports its errors, "no errors" would say more than anybody knows.
  if (counters === 'absent' && uncorrected.length + corrected.length === 0 && !wasThere('hardware_memory')) return null;
  const increase = hardware?.increaseOf(correctedMemoryCounter) ?? 0;
  const items: ObservedItem[] = uncorrected.map((message) => ({
    id: makeId('memory', 'uncorrected', message.subject),
    value: `Errors of ${describePart(message.subject)} that could not be corrected`,
    expected: 'None',
    severity: 'critical',
    meaning: joinSentences(backupFirst, 'Data can be damaged without any sign of it.', describeMessage(message)),
  }));
  if (counted && counted.uncorrected > 0) {
    const same = items.find(({ id }) => id === makeId('memory', 'uncorrected', 'memory'));
    const text = `The memory counted ${counted.uncorrected} of them since the last start.`;
    if (same) same.meaning = joinSentences(same.meaning, text);
    else {
      items.push({
        id: makeId('memory', 'uncorrected', 'memory'),
        value: `Errors of ${describePart('memory')} that could not be corrected`,
        expected: 'None',
        severity: 'critical',
        meaning: joinSentences(backupFirst, 'Data can be damaged without any sign of it.', text),
      });
    }
  }
  const grown = corrected.map(({ subject }) => subject);
  for (const subject of new Set(increase > 0 ? [...grown, 'memory'] : grown)) {
    const message = corrected.find((entry) => entry.subject === subject);
    items.push({
      id: makeId('memory', 'corrected', subject),
      value: `New errors of ${describePart(subject)}, all corrected`,
      expected: 'None',
      severity: 'warning',
      meaning: joinSentences(
        'Nothing has been damaged yet, but a part that causes more and more of them is about to fail.',
        subject === 'memory' && increase > 0 && `The memory counted ${increase} more in the last 7 days.`,
        message && describeMessage(message),
      ),
    });
  }
  const idsOfCounters = ['uncorrected', 'corrected'].map((kind) => makeId('memory', kind, 'memory'));
  return { ...evidence.found(items), cannotTell: ({ id }) => isGone && idsOfCounters.includes(id) };
});

/** Null for a limit that no working sensor has. */
function findLimit({ chip, label, high, critical }: AuditValue<'kernel.temperatures'>[number]): number | null {
  if (looseInput.test(label)) return null;
  const limit = chipsWithUsefulLowerLimit.includes(chip) ? (high ?? critical) : (critical ?? high);
  return limit !== null && limit >= plausibleLimit.lowest && limit <= plausibleLimit.highest ? limit : null;
}

const heatSources = ['kernel.log', 'kernel.temperatures'] as const;
const heatMessageId = makeId('heat', 'message');
const judgeTemperature = judgeFromEither('hardware_temperature', heatSources, (evidence, { wasThere }) => {
  const { value: sensors, isGone } = readAgain(evidence, 'kernel.temperatures');
  const messages = readMessages(evidence, 'overheating');
  if (sensors === 'absent' && messages.length === 0 && !wasThere('hardware_temperature')) return null;
  const all = Array.isArray(sensors) ? sensors : [];
  const isHotterThan = (sensor: (typeof all)[number], margin: number) => {
    const limit = findLimit(sensor);
    return limit !== null && sensor.degrees >= limit - margin && sensor.degrees <= plausibleLimit.highest;
  };
  const describeHeat = ({ chip, label }: (typeof all)[number]) => showText(`${chip}, ${label} is too hot`);
  const advice =
    'Check that the fans are turning and the airflow is not blocked. Heat slows the machine down and makes its parts fail early.';
  const found = evidence.found([
    ...all
      .filter((sensor) => isHotterThan(sensor, 0))
      .map((sensor): ObservedItem => ({
        id: makeId('heat', sensor.chip, sensor.label),
        value: describeHeat(sensor),
        expected: 'Below its limit',
        severity: 'warning',
        meaning: `It has ${sensor.degrees} °C, and its limit is ${findLimit(sensor)} °C. ${advice}`,
      })),
    ...messages.map((message): ObservedItem => ({
      id: heatMessageId,
      value: 'The processor was too hot',
      expected: 'Below its limit',
      severity: 'warning',
      meaning: `${advice} ${describeMessage(message)}`,
    })),
  ]);
  const stillWarm = all.filter((sensor) => isHotterThan(sensor, coolerByDegrees)).map(describeHeat);
  return { ...found, cannotTell: ({ id, value }) => (isGone && id !== heatMessageId) || stillWarm.includes(value) };
});

const describeRestart = (wasInOrder: boolean | null) =>
  wasInOrder === null
    ? 'Restarted without Fleet'
    : wasInOrder
      ? 'Restarted in order, but not by Fleet'
      : 'Stopped suddenly and started again';

const judgeCrashes = judgeFrom('hardware_crashes', 'kernel.boot', (_, evidence, { hardware }) =>
  evidence.found([
    ...(hardware?.restarts ?? []).map(({ bootId, at: restartedAt, wasInOrder }): ObservedItem => ({
      id: makeId('restart', bootId),
      value: `${describeRestart(wasInOrder)}, ${at(restartedAt)}`,
      expected: 'Only restarts by Fleet',
      severity: 'warning',
      meaning: wasInOrder
        ? 'You, a program or the provider restarted it. If you cannot explain it, check who was logged in.'
        : 'Without an orderly shutdown, it was a crash, a power loss, or the provider switched it off. If it happens again, the hardware may be the cause.',
    })),
    ...readMessages(evidence, 'out_of_memory', 'out_of_memory_limit').map((message): ObservedItem => {
      const isWholeMachine = message.kind === 'out_of_memory';
      return {
        id: makeId('memory', message.kind, message.subject),
        value: showText(
          `${message.subject} was stopped for lack of memory${isWholeMachine ? '' : ', at a limit of its own'}`,
        ),
        expected: 'None',
        severity: 'warning',
        meaning: joinSentences(
          isWholeMachine
            ? 'The whole machine ran out of memory. Stop something there, or get more memory.'
            : 'The machine had memory left, but the service or container reached its own limit. Raise the limit, or find out why it needs so much.',
          describeMessage(message),
        ),
      };
    }),
  ]),
);

const describeDisk = (model: string | null) => showText(`${model ?? 'Unknown model'}.`);

const warningTexts: Readonly<Record<NonNullable<Disk['health']>['warnings'][number], string>> = {
  spare: 'its spare space is used up',
  temperature: 'it is too hot or too cold',
  reliability: 'it has become unreliable',
  read_only: 'it has become read-only',
  memory_backup: 'it can lose data when the power fails',
  persistent_memory: 'its memory has become unreliable',
};

const counterTexts: Readonly<Record<(typeof diskCounters)[number], string>> = {
  reallocated: 'replaced sectors',
  pending: 'sectors that it cannot read',
  media_errors: 'errors when reading or writing',
};

const referenceIn = (hardware: Subject['hardware'], disk: Disk) =>
  hardware?.referenceOf('disk', disk.name) ?? disk.name;
const diskFindings = ['failing', 'worn', 'growing', 'heat'] as const;
const diskId = (reference: string, kind: (typeof diskFindings)[number]) => makeId('disk', reference, kind);
const diskTestId = (reference: string) => makeId('disk test', reference);

/** With a margin, a disk that was too hot stays so until it is clearly cooler. */
const isDiskHot = ({ health }: Disk, margin: number) =>
  health !== null &&
  (health.warnings.includes('temperature') ||
    (health.temperature !== null &&
      health.temperature_limit !== null &&
      health.temperature >= health.temperature_limit - margin));

function judgeDisk(disk: Disk, { hardware }: Subject): ObservedItem[] {
  const { name, health } = disk;
  const reference = referenceIn(hardware, disk);
  if (!health) return [];
  const create = (
    kind: (typeof diskFindings)[number],
    severity: ObservedItem['severity'],
    text: string,
    expected: string,
    meaning: string,
  ): ObservedItem => ({
    id: diskId(reference, kind),
    value: showText(`${name} ${text}`),
    state: text,
    expected,
    severity,
    meaning: joinSentences(severity === 'critical' && backupFirst, meaning, describeDisk(disk.model)),
  });
  const serious = health.warnings.filter((warning) => warning !== 'temperature');
  const reasons = [
    ...health.failing.map((attribute) => showText(`${attribute} is below the limit of its maker`)),
    ...serious.map((warning) => warningTexts[warning]),
  ];
  // A disk that is only too hot also says that it did not pass.
  const isFailing = reasons.length > 0 || (health.passed === false && !health.warnings.includes('temperature'));
  const increases = diskCounters.flatMap((counter) => {
    const increase = hardware?.increaseOf(diskCounter(reference, counter)) ?? 0;
    if (increase === 0) return [];
    const now = health[counter];
    // Sectors that wait go away by themselves, when they are written again. The other counters only grow, unless somebody sets them back.
    const isSetBack = counter !== 'pending' && hardware?.wasSetBack(diskCounter(reference, counter));
    return [
      `${increase} more ${counterTexts[counter]}, ${isSetBack ? `now ${now ?? 'unknown'} because its counter was set back` : `now ${now ?? 'unknown'}`}`,
    ];
  });
  return [
    ...(isFailing
      ? [
          create(
            'failing',
            'critical',
            'is failing',
            'Healthy',
            `The disk reports this itself${reasons.length > 0 ? `: ${reasons.join(', ')}` : ''}. Have it replaced.`,
          ),
        ]
      : []),
    ...(health.wear_percent !== null && health.wear_percent >= wornPercent
      ? [
          create(
            'worn',
            'warning',
            'is worn',
            `Below ${wornPercent}%`,
            `${health.wear_percent}% of its rated write endurance is used. Plan to replace it.`,
          ),
        ]
      : []),
    ...(increases.length > 0
      ? [
          create(
            'growing',
            'warning',
            'has new errors',
            'No new ones',
            `In the last 7 days: ${increases.join(', ')}. A disk on which these numbers grow often fails soon, so check your backup.`,
          ),
        ]
      : []),
    ...(isDiskHot(disk, 0)
      ? [
          create(
            'heat',
            'warning',
            'is too hot',
            'Below its limit',
            `It has ${health.temperature ?? 'an unknown number of'} °C${health.temperature_limit === null ? '' : `, and its limit is ${health.temperature_limit} °C`}.`,
          ),
        ]
      : []),
  ];
}

/** Without those that never said anything about their health, such as the disks of a virtual machine. */
const listSpeakingDisks = (all: Disk[], hidden: Part[]) =>
  all.filter(({ state, name }) => state !== 'unsupported' || hidden.some(({ hiddenAs }) => hiddenAs === name));

/** What a disk that answers does not say. Silence about it is no good news. */
const listUnsaid = ({ health }: Disk): (typeof diskFindings)[number][] =>
  health
    ? [
        ...(health.passed === null ? (['failing'] as const) : []),
        ...(health.wear_percent === null ? (['worn'] as const) : []),
        ...(health.temperature === null ? (['heat'] as const) : []),
      ]
    : [];

function describeSilence({ name, state, problem }: Disk): string {
  const texts: Readonly<Record<string, string>> = {
    unsupported: `${name}: it no longer reports its health`,
    asleep: `${name} is in standby and was not woken`,
    off: `SMART is switched off on ${name}`,
  };
  return showText(texts[state] ?? `${name}: ${problem ?? 'no answer'}`);
}

/** What is known from before stays for a disk that gives no answer now, also when its name is another one. */
function foundOnDisks(disks: Disk[], evidence: Evidence, items: ObservedItem[]): Observation {
  const unclear = noteUnclear(evidence, 'disk');
  const hidden = evidence.subject.hardware?.listParts('disk', 'hidden') ?? [];
  const unknownIds = [
    ...[...hidden.map(({ reference }) => reference), ...unclear].flatMap((reference) => [
      ...diskFindings.map((kind) => diskId(reference, kind)),
      diskTestId(reference),
    ]),
    ...unclear.flatMap((reference) => [goneId('disk', reference), silentId(reference)]),
  ];
  const unsaidIds = disks.flatMap((disk) =>
    listUnsaid(disk).map((kind) => diskId(referenceIn(evidence.subject.hardware, disk), kind)),
  );
  // No problem of the whole check, because a disk that never answers would then keep the findings of all others for ever.
  evidence.notes.push(...disks.filter(({ state }) => state !== 'read').map(describeSilence));
  return {
    ...evidence.found(items),
    cannotTell: ({ id }) =>
      unknownIds.includes(id) ||
      unsaidIds.includes(id) ||
      disks.some(
        (disk) =>
          id === diskId(referenceIn(evidence.subject.hardware, disk), 'heat') && isDiskHot(disk, coolerByDegrees),
      ),
  };
}

/** One that answered before and has not for a day. That others never answer is only noted. */
const describeSilent = (now: Date, { name, hiddenAs, reference, silentSince, detail }: Part): ObservedItem[] =>
  silentSince && now.getTime() - new Date(silentSince).getTime() >= longestUnknownMilliseconds
    ? [
        {
          id: silentId(reference),
          value: showText(`${hiddenAs ?? name} gives no answer any more`),
          state: 'silent',
          expected: 'Says how healthy it is',
          severity: 'warning',
          meaning: joinSentences(
            `It reported its health before, and has not since ${at(silentSince)}.`,
            'The disk or its cable may be broken, so check your backup.',
            describeDisk(detail),
          ),
        },
      ]
    : [];

const judgeDisks = judgeFrom('hardware_disks', 'health.disks', (all, evidence, subject) => {
  const hidden = subject.hardware?.listParts('disk', 'hidden') ?? [];
  const disks = listSpeakingDisks(all, hidden);
  const missing = subject.hardware?.listParts('disk', 'missing') ?? [];
  const unclear = subject.hardware?.listParts('disk', 'unclear') ?? [];
  if (disks.length + missing.length + unclear.length === 0) {
    return { notThere: 'No disk reports its health' };
  }
  return foundOnDisks(disks, evidence, [
    ...disks.flatMap((disk) => judgeDisk(disk, subject)),
    ...hidden.flatMap((part) => describeSilent(subject.now, part)),
    ...missing.map((part) =>
      describeMissing(
        part,
        part.name,
        part.wasFailing ? 'critical' : 'warning',
        joinSentences(
          'This disk was there before. A disk that fails completely disappears like this.',
          subject.hardware?.hasTwin(part) &&
            'Another disk has the same serial number, so it may be that one instead. Compare the disks with their labels.',
          describeDisk(part.detail),
        ),
      ),
    ),
  ]);
});

const judgeDiskTests = judgeFrom('hardware_disk_tests', 'health.disks', (all, evidence, { wasThere, hardware }) => {
  const disks = listSpeakingDisks(all, hardware?.listParts('disk', 'hidden') ?? []).filter(
    ({ health }) => health === null || health.self_test.can_test,
  );
  if (!disks.some(({ health }) => health) && !wasThere('hardware_disk_tests')) return null;
  return foundOnDisks(
    disks,
    evidence,
    disks.flatMap((disk): ObservedItem[] => {
      const last = disk.health?.self_test.last;
      if (last?.result !== 'failed') return [];
      const hours = last.power_on_hours === null ? '' : ` after ${last.power_on_hours} hours of running`;
      return [
        {
          id: diskTestId(referenceIn(hardware, disk)),
          value: showText(`${disk.name} failed its self-test`),
          state: 'failed',
          expected: 'Passed',
          severity: 'critical',
          meaning: joinSentences(
            backupFirst,
            showText(`The test "${last.kind}"${hours} found a defective area on the disk. Have the disk replaced.`),
            describeDisk(disk.model),
          ),
        },
      ];
    }),
  );
});

const workTexts: Readonly<Record<string, string>> = {
  recovery: 'being rebuilt',
  resync: 'being brought in step',
  reshape: 'being changed to another form',
  check: 'being checked',
  repair: 'being repaired',
};
export const describeWork = (work: string, percent: number | null) =>
  `${workTexts[work] ?? work}${percent === null ? '' : `, ${percent}% done`}`;

const arrayId = (reference: string) => makeId('array', reference);
const mismatchesId = (reference: string) => makeId('mismatches', reference);

/** How many disks each level can lose. RAID 1 and 10 depend on which ones, so for them only the kernel knows. */
const spareDisks: Readonly<Record<string, number>> = { linear: 0, raid0: 0, raid4: 1, raid5: 1, raid6: 2 };

/** From a disk too many that failed to data that nobody can reach. */
const harmOfArrays = { failedDisk: 0, incomplete: 1, notStarted: 2, lostData: 3 };

const judgeRaid = judgeFrom('hardware_raid', 'health.arrays', (arrays, evidence, { hardware, wasThere }) => {
  const missing = hardware?.listParts('array', 'missing') ?? [];
  if (arrays.length === 0 && missing.length === 0 && !wasThere('hardware_raid')) return null;
  const unclear = noteUnclear(evidence, 'array');
  const found = evidence.found([
    ...missing.map((part) =>
      describeMissing(
        part,
        `${part.name}${part.detail ? ` (${part.detail})` : ''}`,
        'critical',
        'This array was there before. Its data is currently inaccessible.',
      ),
    ),
    ...arrays.flatMap((array): ObservedItem[] => {
      const { name, level, expected_members: expected, working_members: working, failed, work, mismatches } = array;
      const reference = hardware?.referenceOf('array', name) ?? name;
      const isIncomplete = expected !== null && working !== null && working < expected;
      const title = showText(`${name}${level ? ` (${level})` : ''}`);
      const hasLostData =
        array.is_broken || (isIncomplete && expected - working > (spareDisks[level ?? ''] ?? expected));
      const problem = hasLostData
        ? 'has lost too many disks'
        : !array.is_running
          ? 'did not start'
          : isIncomplete
            ? `is not complete, ${working} of ${expected} disks work`
            : failed.length > 0
              ? 'has a failed disk'
              : null;
      const kindOfHarm = hasLostData
        ? 'lostData'
        : !array.is_running
          ? 'notStarted'
          : isIncomplete
            ? 'incomplete'
            : 'failedDisk';
      const lostDisks = isIncomplete ? expected - working : 0;
      const facts = joinSentences(
        expected !== null && working !== null && `${working} of ${expected} disks work.`,
        failed.length > 0 && showText(`Failed: ${failed.join(', ')}.`),
        work && `It is ${describeWork(work, array.work_percent)}.`,
      );
      return [
        ...(problem
          ? [
              {
                id: arrayId(reference),
                value: `${title} ${problem}`,
                // An accepted array that loses one more disk is another finding.
                state: hasLostData ? problem : `${problem}, ${isIncomplete ? working : failed.length}`,
                harm: { of: reference, numbers: [harmOfArrays[kindOfHarm], lostDisks, failed.length] },
                expected: 'All disks work',
                severity: 'critical' as const,
                meaning: joinSentences(
                  backupFirst,
                  array.is_running && !hasLostData
                    ? 'The data is still there, but it can be lost if another disk fails.'
                    : 'Its data is inaccessible.',
                  facts,
                ),
              },
            ]
          : []),
        ...(mismatches
          ? [
              {
                id: mismatchesId(reference),
                value: `The disks of ${title} differ`,
                state: 'mismatches',
                expected: 'The same data on each',
                severity: 'warning' as const,
                meaning:
                  `The last check found ${mismatches} sectors that differ between the disks. On RAID 1 and RAID 10 that hold swap space, this can ` +
                  'be harmless. Otherwise, a disk or its cable writes incorrect data. Check the health of the disks.',
              },
            ]
          : []),
      ];
    }),
  ]);
  const unclearIds = unclear.flatMap((reference) => [
    arrayId(reference),
    mismatchesId(reference),
    goneId('array', reference),
  ]);
  return { ...found, cannotTell: ({ id }) => unclearIds.includes(id) };
});

/** The owner pastes it, so a name that a machine made up must stay one word of it. One that cannot be shown as it is gives no command. */
const describeScrubCommand = (type: 'zfs' | 'btrfs', name: string) =>
  showText(name) === name
    ? `Start one on the machine: sudo ${type === 'zfs' ? 'zpool scrub' : 'btrfs scrub start'} ${shellQuote(name)}`
    : 'Start one on the machine.';

const judgeScrubs = judgeFrom('hardware_scrubs', 'health.scrubs', (scrubs, evidence, { hardware, now, wasThere }) => {
  if (scrubs.length === 0 && !wasThere('hardware_scrubs')) return null;
  return evidence.found(
    scrubs.flatMap(({ name, type, state, finished_at: finishedAt }): ObservedItem[] => {
      const last = finishedAt ? new Date(finishedAt) : (hardware?.scrubbedAt({ name, type }) ?? null);
      const isRecent = last !== null && now.getTime() - last.getTime() <= longestWithoutScrubDays * dayMilliseconds;
      if (isRecent || state === 'running') return [];
      return [
        {
          id: makeId('scrub', (type === 'zfs' && hardware?.referenceOf('pool', name)) || name),
          state: 'not verified',
          value: showText(`${name} was not verified in the last ${longestWithoutScrubDays} days`),
          expected: `Every ${longestWithoutScrubDays} days`,
          severity: 'warning',
          meaning: joinSentences(
            'Only a scrub finds damaged data that is never read.',
            last ? `The last one finished ${formatMoment(last)}.` : 'Fleet does not know of a completed one.',
            describeScrubCommand(type, name),
          ),
        },
      ];
    }),
  );
});

export const hardwareJudges: Readonly<Record<(typeof hardwareCheckKeys)[number], Judge>> = {
  hardware_disks: judgeDisks,
  hardware_disk_tests: judgeDiskTests,
  hardware_raid: judgeRaid,
  hardware_filesystems: judgeFilesystems,
  hardware_read_only: judgeReadOnly,
  hardware_disk_errors: judgeDiskErrors,
  hardware_memory: judgeMemory,
  hardware_temperature: judgeTemperature,
  hardware_crashes: judgeCrashes,
  hardware_scrubs: judgeScrubs,
};
