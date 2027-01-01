import {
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
  notThere,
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
  'Check your backup first. Run no repair such as fsck before that, because it can make the damage worse.';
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

/** What the machine could say before and cannot now is a problem. Without this its open findings would end as if all were well. */
function readAgain<Name extends AuditCheckName>(evidence: Evidence, name: Name) {
  const value = evidence.readIfPresent(name);
  const isLost = (value === 'absent' || value === 'missing') && evidence.subject.hardware?.wasRead(name);
  return isLost ? evidence.read(name) : value;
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
    if (value === 'absent' || value === 'missing') return notThere(name, value);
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

const describeMissing = (
  part: Part,
  title: string,
  severity: ObservedItem['severity'],
  text: string,
): ObservedItem => ({
  id: makeId(part.kind, part.reference, 'gone'),
  value: showText(`${title} is gone`),
  expected: 'Still there',
  severity,
  meaning: joinSentences(severity === 'critical' && backupFirst, text, 'If you removed it yourself, this is expected.'),
});

/** An empty list where the machine has nothing to say about it. */
function readMessages(evidence: Evidence, ...kinds: Message['kind'][]): Message[] {
  const messages = readAgain(evidence, 'kernel.messages');
  return Array.isArray(messages) ? messages.filter(({ kind }) => kinds.includes(kind)) : [];
}

const readOnlyId = (place: string) => makeId('read only', place);
const judgeReadOnly = judgeFrom('hardware_read_only', 'kernel.mounts', (mounts, evidence) => {
  const boot = evidence.readIfPresent('kernel.boot');
  const startedAt = boot && typeof boot === 'object' ? new Date(boot.started_at).getTime() : 0;
  // Before Linux 6.15 only this message tells that ext4 or XFS stopped itself. The names of devices hold until the next start.
  const stopped = readMessages(evidence, 'filesystem_stopped').filter(
    ({ last_at: lastAt }) => new Date(lastAt).getTime() >= startedAt,
  );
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
            'Programs cannot save anything there. A filesystem does this by itself after an error of its disk.',
            showText(`It is ${mount.type}${mount.device ? ` on ${mount.device}` : ''}.`),
            message && describeMessage(message),
          ),
        },
      ];
    }),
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
    'The kernel had to wait for the disk or connect it again. Often a cable or its power is the reason, and sometimes the disk.',
    describeMessage(message),
  ),
});

const judgeDiskErrors = judgeFrom('hardware_disk_errors', 'kernel.messages', (messages, evidence) =>
  evidence.found(
    messages
      .filter(({ kind, count }) => kind === 'disk_error' || (kind === 'disk_reset' && count >= repeatedErrors))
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
            'The kernel could not read or write something there. The disk, its cable or the storage of the provider can be the reason.',
            describeMessage(message),
          ),
        };
      }),
  ),
);

const filesystemId = (place: string) => makeId('filesystem', place);
const judgeFilesystems = judgeFrom(
  'hardware_filesystems',
  'kernel.filesystem_errors',
  (filesystems, evidence, { hardware }) => {
    const mounts = evidence.readIfPresent('kernel.mounts');
    const messages = readMessages(evidence, 'filesystem_error');
    const counted = filesystems.filter(
      ({ errors, lost_files: lostFiles, type, state }) =>
        errors > 0 || lostFiles > 0 || (type === 'zfs' ? state !== 'ONLINE' : state !== null),
    );
    const placeOf = (device: string) =>
      (Array.isArray(mounts) && mounts.find((mount) => mount.device === device)?.mount_point) || device;
    const create = (place: string, evidenceText: (string | null | false)[]): ObservedItem => ({
      id: filesystemId(place),
      value: showText(`Errors on ${place}`),
      expected: 'None',
      severity: 'critical',
      meaning: joinSentences(backupBeforeRepair, 'Files there can be damaged.', ...evidenceText),
    });
    const found = evidence.found([
      ...counted.map(({ name, type, device, errors, last_error_at: lastAt, lost_files: lostFiles, state }) => {
        const message = messages.find(({ subject }) => subject === device);
        return create(name, [
          showText(
            `The ${type} filesystem has counted ${countOf(errors, 'error')}${lastAt ? `, the last ${at(lastAt)}` : ''}.`,
          ),
          state !== null && state !== 'ONLINE' && showText(`Its state is ${state}.`),
          lostFiles > 0 && `It could not repair the data of ${lostFiles} files or parts of them.`,
          message ? describeMessage(message) : null,
        ]);
      }),
      // XFS has no counter, so its messages are all that there is.
      ...messages
        .filter(({ subject }) => !counted.some(({ device }) => device === subject))
        .map((message) => create(placeOf(message.subject), [describeMessage(message)])),
      ...(hardware?.listParts('pool', 'missing') ?? []).map((part) =>
        describeMissing(part, part.name, 'critical', 'This ZFS pool was there before. Its data cannot be reached now.'),
      ),
    ]);
    const present = [
      ...filesystems.map(({ name }) => name),
      ...(Array.isArray(mounts) ? mounts.map(({ mount_point: place }) => place) : []),
    ].map(filesystemId);
    const isMountPoint = (id: string) => id.startsWith(filesystemId('/')) && !id.startsWith(filesystemId('/dev/'));
    return { ...found, cannotTell: ({ id }) => isMountPoint(id) && !present.includes(id) };
  },
);

const describePart = (subject: string) => (subject === 'memory' ? 'the memory' : 'the processor');

const memorySources = ['kernel.messages', 'kernel.memory_errors'] as const;
const judgeMemory = judgeFromEither('hardware_memory', memorySources, (evidence, { hardware, wasThere }) => {
  const counters = readAgain(evidence, 'kernel.memory_errors');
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
    meaning: joinSentences(backupFirst, 'Data can be damaged without a sign.', describeMessage(message)),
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
        meaning: joinSentences(backupFirst, 'Data can be damaged without a sign.', text),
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
        'Nothing was damaged yet, but a part that makes more and more of them is about to fail.',
        subject === 'memory' && increase > 0 && `The memory counted ${increase} more in the last 7 days.`,
        message && describeMessage(message),
      ),
    });
  }
  return evidence.found(items);
});

/** Null for a limit that no working sensor has. */
function findLimit({ chip, label, high, critical }: AuditValue<'kernel.temperatures'>[number]): number | null {
  if (looseInput.test(label)) return null;
  const limit = chipsWithUsefulLowerLimit.includes(chip) ? (high ?? critical) : (critical ?? high);
  return limit !== null && limit >= plausibleLimit.lowest && limit <= plausibleLimit.highest ? limit : null;
}

const heatSources = ['kernel.messages', 'kernel.temperatures'] as const;
const judgeTemperature = judgeFromEither('hardware_temperature', heatSources, (evidence, { wasThere }) => {
  const sensors = readAgain(evidence, 'kernel.temperatures');
  const messages = readMessages(evidence, 'overheating');
  if (sensors === 'absent' && messages.length === 0 && !wasThere('hardware_temperature')) return null;
  const all = Array.isArray(sensors) ? sensors : [];
  const isHotterThan = (sensor: (typeof all)[number], margin: number) => {
    const limit = findLimit(sensor);
    return limit !== null && sensor.degrees >= limit - margin && sensor.degrees <= plausibleLimit.highest;
  };
  const describeHeat = ({ chip, label }: (typeof all)[number]) => showText(`${chip}, ${label} is too hot`);
  const advice =
    'Look whether the fans turn and the air can pass. Heat makes the machine slow and its parts fail early.';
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
      id: makeId('heat', 'message'),
      value: 'The processor was too hot',
      expected: 'Below its limit',
      severity: 'warning',
      meaning: `${advice} ${describeMessage(message)}`,
    })),
  ]);
  const stillWarm = all.filter((sensor) => isHotterThan(sensor, coolerByDegrees)).map(describeHeat);
  return { ...found, cannotTell: ({ value }) => stillWarm.includes(value) };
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
        ? 'You, a program or the provider restarted it. If nobody did, look who was logged in.'
        : 'Without an orderly stop it is a crash, a loss of power, or the provider switched it off. If it happens again, the hardware can be the reason.',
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
            ? 'The whole machine had no memory left. Stop something there, or get more memory.'
            : 'The machine had memory left, but the service or container may not use more. Raise its limit, or look why it needs so much.',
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

const referenceIn = (hardware: Subject['hardware'], disk: Disk) => hardware?.referenceOf(disk) ?? disk.name;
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
            `The disk says so itself${reasons.length > 0 ? `: ${reasons.join(', ')}` : ''}. Have it replaced.`,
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
            `${health.wear_percent}% of the writing that it was made for is used. Plan to replace it.`,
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
            `In the last 7 days: ${increases.join(', ')}. A disk on which they grow often fails soon, so check your backup.`,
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

/** What is known from before stays for a disk that gives no answer now, also when its name is another one. */
function foundOnDisks(disks: Disk[], evidence: Evidence, items: ObservedItem[]): Observation {
  const hidden = evidence.subject.hardware?.listParts('disk', 'hidden') ?? [];
  const hiddenIds = hidden.flatMap(({ reference }) => [
    ...diskFindings.map((kind) => diskId(reference, kind)),
    diskTestId(reference),
  ]);
  const unsaidIds = disks.flatMap((disk) =>
    listUnsaid(disk).map((kind) => diskId(referenceIn(evidence.subject.hardware, disk), kind)),
  );
  for (const { name } of disks.filter(({ state }) => state === 'unsupported')) {
    evidence.problems.push(showText(`${name}: it says nothing about its health any more`));
  }
  for (const { name, problem } of disks.filter(({ state }) => state === 'unreadable')) {
    evidence.problems.push(showText(`${name}: ${problem ?? 'no answer'}`));
  }
  const silent = disks.filter(({ state }) => state === 'asleep' || state === 'off');
  const notes = silent.map(({ name, state }) =>
    showText(state === 'asleep' ? `${name} sleeps and was not woken` : `SMART is switched off on ${name}`),
  );
  return {
    ...evidence.found(items, notes.join('. ') || null),
    cannotTell: ({ id, value }) =>
      hiddenIds.includes(id) ||
      unsaidIds.includes(id) ||
      disks.some((disk) => value === showText(`${disk.name} is too hot`) && isDiskHot(disk, coolerByDegrees)),
  };
}

const judgeDisks = judgeFrom('hardware_disks', 'health.disks', (all, evidence, subject) => {
  const disks = listSpeakingDisks(all, subject.hardware?.listParts('disk', 'hidden') ?? []);
  const missing = subject.hardware?.listParts('disk', 'missing') ?? [];
  if (disks.length === 0 && missing.length === 0) return { notThere: 'No disk says anything about its health' };
  return foundOnDisks(disks, evidence, [
    ...disks.flatMap((disk) => judgeDisk(disk, subject)),
    ...missing.map((part) =>
      describeMissing(
        part,
        part.name,
        part.wasFailing ? 'critical' : 'warning',
        joinSentences(
          'This disk was there before. One that fails completely disappears like this.',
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
          expected: 'Passed',
          severity: 'critical',
          meaning: joinSentences(
            backupFirst,
            showText(`The test "${last.kind}"${hours} found a part of the disk that does not work. Have it replaced.`),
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

/** How many disks each level can lose. RAID 1 and 10 depend on which ones, so for them only the kernel knows. */
const spareDisks: Readonly<Record<string, number>> = { linear: 0, raid0: 0, raid4: 1, raid5: 1, raid6: 2 };

const judgeRaid = judgeFrom('hardware_raid', 'health.arrays', (arrays, evidence, { hardware, wasThere }) => {
  const missing = hardware?.listParts('array', 'missing') ?? [];
  if (arrays.length === 0 && missing.length === 0 && !wasThere('hardware_raid')) return null;
  return evidence.found([
    ...missing.map((part) =>
      describeMissing(
        part,
        `${part.name}${part.detail ? ` (${part.detail})` : ''}`,
        'critical',
        'This array was there before. Its data cannot be reached now.',
      ),
    ),
    ...arrays.flatMap((array): ObservedItem[] => {
      const { name, level, expected_members: expected, working_members: working, failed, work, mismatches } = array;
      const isIncomplete = expected !== null && working !== null && working < expected;
      const title = showText(`${name}${level ? ` (${level})` : ''}`);
      const hasLostData =
        array.is_broken || (isIncomplete && expected - working > (spareDisks[level ?? ''] ?? expected));
      const problem = hasLostData
        ? 'has lost too many disks'
        : !array.is_running
          ? 'did not start'
          : isIncomplete
            ? 'is not complete'
            : failed.length > 0
              ? 'has a failed disk'
              : null;
      const facts = joinSentences(
        expected !== null && working !== null && `${working} of ${expected} disks work.`,
        failed.length > 0 && showText(`Failed: ${failed.join(', ')}.`),
        work && `It is ${describeWork(work, array.work_percent)}.`,
      );
      return [
        ...(problem
          ? [
              {
                id: makeId('array', name),
                value: `${title} ${problem}`,
                expected: 'All disks work',
                severity: 'critical' as const,
                meaning: joinSentences(
                  backupFirst,
                  array.is_running && !hasLostData
                    ? 'The data is still there, but another disk that fails can take it away.'
                    : 'Its data cannot be reached.',
                  facts,
                ),
              },
            ]
          : []),
        ...(mismatches
          ? [
              {
                id: makeId('mismatches', name),
                value: `The disks of ${title} differ`,
                expected: 'The same data on each',
                severity: 'warning' as const,
                meaning:
                  `The last check found ${mismatches} sectors that are not the same on all disks. On RAID 1 and 10 with swap on them this can ` +
                  'be harmless. Otherwise a disk or its cable writes wrong data. Look at the health of the disks.',
              },
            ]
          : []),
      ];
    }),
  ]);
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
      const last = finishedAt ? new Date(finishedAt) : (hardware?.scrubbedAt(name) ?? null);
      const isRecent = last !== null && now.getTime() - last.getTime() <= longestWithoutScrubDays * dayMilliseconds;
      if (isRecent || state === 'running') return [];
      return [
        {
          id: makeId('scrub', name),
          value: showText(`${name} was not verified in the last ${longestWithoutScrubDays} days`),
          expected: `Every ${longestWithoutScrubDays} days`,
          severity: 'warning',
          meaning: joinSentences(
            'Damaged data that nobody reads is found only by a scrub.',
            last ? `The last one finished ${formatMoment(last)}.` : 'Fleet knows of none that finished.',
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
