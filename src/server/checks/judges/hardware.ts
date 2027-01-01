import type { AuditCheckName, AuditValue, CheckKey, hardwareCheckKeys } from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { correctedMemoryCounter, diskCounter, diskCounters, referenceOf } from '../../hardware/hardwareSnapshot';
import {
  Evidence,
  makeId,
  showText,
  type Judge,
  type Observation,
  type ObservedItem,
  type Subject,
} from '../observation';

// `value` goes into events and messages, so it never has a serial number. It has no number that changes either, because another value is
// another finding. Both are in `meaning`, which only the pages show.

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
/** The lower limit of a processor is only where its fan runs at full speed. */
const processorChips = ['coretemp', 'k10temp', 'zenpower'];

type Message = AuditValue<'kernel.messages'>[number];
type Disk = AuditValue<'health.disks'>[number];

const at = (moment: string) => formatMoment(new Date(moment));
const times = (count: number) => (count === 1 ? 'once' : `${count} times`);
const describeMessage = ({ count, last_at: lastAt, last_message: message }: Message) =>
  `Seen ${times(count)} in 7 days, last ${at(lastAt)}: ${showText(message)}`;
const joinSentences = (...sentences: (string | null | undefined | false)[]) => sentences.filter(Boolean).join(' ');

/** A check that applies only where the machine has the thing, and that says nothing before the first answer. */
const judgeFrom =
  <Name extends AuditCheckName>(
    key: CheckKey,
    name: Name,
    judge: (value: AuditValue<Name>, evidence: Evidence, subject: Subject) => Observation | null,
  ): Judge =>
  (subject) => {
    const evidence = new Evidence(subject);
    const value = evidence.readIfPresent(name);
    if (value === 'absent' || value === 'missing') return null;
    if (value === null) return subject.wasThere(key) ? evidence.found([]) : null;
    return judge(value, evidence, subject);
  };

/** An empty list where the machine has nothing to say about it. */
function readMessages(evidence: Evidence, ...kinds: Message['kind'][]): Message[] {
  const messages = evidence.readIfPresent('kernel.messages');
  return Array.isArray(messages) ? messages.filter(({ kind }) => kinds.includes(kind)) : [];
}

const judgeReadOnly = judgeFrom('hardware_read_only', 'kernel.mounts', (mounts, evidence) => {
  const boot = evidence.readIfPresent('kernel.boot');
  const startedAt = boot && typeof boot === 'object' ? new Date(boot.started_at).getTime() : 0;
  // Before Linux 6.15 only this message tells that ext4 or XFS stopped itself. The names of devices hold until the next start.
  const stopped = readMessages(evidence, 'filesystem_stopped').filter(
    ({ last_at: lastAt }) => new Date(lastAt).getTime() >= startedAt,
  );
  return evidence.found(
    mounts.flatMap((mount): ObservedItem[] => {
      const message = stopped.find(({ subject }) => subject === mount.device);
      const isSwitched = mount.is_read_only && mount.wanted_read_only === false;
      if (!mount.is_stopped && !message && !isSwitched) return [];
      return [
        {
          id: makeId('read only', mount.mount_point),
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
});

const judgeDiskErrors = judgeFrom('hardware_disk_errors', 'kernel.messages', (messages, evidence) =>
  evidence.found(
    messages
      .filter(({ kind }) => kind === 'disk_error')
      .map((message) => {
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

const judgeFilesystems = judgeFrom('hardware_filesystems', 'kernel.filesystem_errors', (filesystems, evidence) => {
  const mounts = evidence.readIfPresent('kernel.mounts');
  const messages = readMessages(evidence, 'filesystem_error');
  const counted = filesystems.filter(
    ({ errors, lost_files: lostFiles, type, state }) =>
      errors > 0 || lostFiles > 0 || (type === 'zfs' ? state !== 'ONLINE' : state !== null),
  );
  const placeOf = (device: string) =>
    (Array.isArray(mounts) && mounts.find((mount) => mount.device === device)?.mount_point) || device;
  const create = (place: string, evidenceText: (string | null | false)[]): ObservedItem => ({
    id: makeId('filesystem', place),
    value: showText(`Errors on ${place}`),
    expected: 'None',
    severity: 'critical',
    meaning: joinSentences(backupBeforeRepair, 'Files there can be damaged.', ...evidenceText),
  });
  return evidence.found([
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
  ]);
});

const describePart = (subject: string) => (subject === 'memory' ? 'the memory' : 'the processor');

const judgeMemory = judgeFrom('hardware_memory', 'kernel.messages', (_, evidence, { hardware, wasThere }) => {
  const counters = evidence.readIfPresent('kernel.memory_errors');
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
function findLimit({ chip, high, critical }: AuditValue<'kernel.temperatures'>[number]): number | null {
  const limit = processorChips.includes(chip) ? critical : (high ?? critical);
  return limit !== null && limit >= plausibleLimit.lowest && limit <= plausibleLimit.highest ? limit : null;
}

const judgeTemperature = judgeFrom('hardware_temperature', 'kernel.messages', (_, evidence, { wasThere }) => {
  const sensors = evidence.readIfPresent('kernel.temperatures');
  const messages = readMessages(evidence, 'overheating');
  if (sensors === 'absent' && messages.length === 0 && !wasThere('hardware_temperature')) return null;
  const isTooHot = (sensor: AuditValue<'kernel.temperatures'>[number]) => {
    const limit = findLimit(sensor);
    return limit !== null && sensor.degrees >= limit && sensor.degrees <= plausibleLimit.highest;
  };
  const advice =
    'Look whether the fans turn and the air can pass. Heat makes the machine slow and its parts fail early.';
  return evidence.found([
    ...(Array.isArray(sensors) ? sensors : []).filter(isTooHot).map((sensor): ObservedItem => ({
      id: makeId('heat', sensor.chip, sensor.label),
      value: showText(`${sensor.chip}, ${sensor.label} is too hot`),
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

const describeDisk = ({ model, serial }: Disk) =>
  showText(`${model ?? 'Unknown model'}, serial number ${serial ?? 'unknown'}.`);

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

function judgeDisk(disk: Disk, { hardware }: Subject): ObservedItem[] {
  const { name, health } = disk;
  if (!health) return [];
  const create = (
    kind: string,
    severity: ObservedItem['severity'],
    text: string,
    expected: string,
    meaning: string,
  ): ObservedItem => ({
    id: makeId('disk', referenceOf(disk), kind),
    value: showText(`${name} ${text}`),
    expected,
    severity,
    meaning: joinSentences(severity === 'critical' && backupFirst, meaning, describeDisk(disk)),
  });
  const serious = health.warnings.filter((warning) => warning !== 'temperature');
  const reasons = [
    ...health.failing.map((attribute) => showText(`${attribute} is below the limit of its maker`)),
    ...serious.map((warning) => warningTexts[warning]),
  ];
  // A disk that is only too hot also says that it did not pass.
  const isFailing = reasons.length > 0 || (health.passed === false && !health.warnings.includes('temperature'));
  const increases = diskCounters.flatMap((counter) => {
    const increase = hardware?.increaseOf(diskCounter(disk, counter)) ?? 0;
    return increase > 0 ? [`${increase} more ${counterTexts[counter]}, now ${health[counter] ?? 'unknown'}`] : [];
  });
  const isTooHot =
    health.warnings.includes('temperature') ||
    (health.temperature !== null &&
      health.temperature_limit !== null &&
      health.temperature >= health.temperature_limit);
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
    ...(isTooHot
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

/** What is known from before stays for a disk that gives no answer now, and the value of each finding begins with its name. */
function foundOnDisks(disks: Disk[], evidence: Evidence, items: ObservedItem[]): Observation {
  for (const { name, problem } of disks.filter(({ state }) => state === 'unreadable')) {
    evidence.problems.push(showText(`${name}: ${problem ?? 'no answer'}`));
  }
  const silent = disks.filter(({ state }) => state === 'asleep' || state === 'off');
  const notes = silent.map(({ name, state }) =>
    showText(state === 'asleep' ? `${name} sleeps and was not woken` : `SMART is switched off on ${name}`),
  );
  return {
    ...evidence.found(items, notes.join('. ') || null),
    cannotTell: ({ value }) => silent.some(({ name }) => value.startsWith(showText(`${name} `))),
  };
}

const judgeDisks = judgeFrom('hardware_disks', 'health.disks', (all, evidence, subject) => {
  const disks = all.filter(({ state }) => state !== 'unsupported');
  if (disks.length === 0) return null;
  return foundOnDisks(
    disks,
    evidence,
    disks.flatMap((disk) => judgeDisk(disk, subject)),
  );
});

const judgeDiskTests = judgeFrom('hardware_disk_tests', 'health.disks', (all, evidence, { wasThere }) => {
  const disks = all.filter(({ state, health }) => (health ? health.self_test.can_test : state !== 'unsupported'));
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
          id: makeId('disk test', referenceOf(disk)),
          value: showText(`${disk.name} failed its self-test`),
          expected: 'Passed',
          severity: 'critical',
          meaning: joinSentences(
            backupFirst,
            showText(`The test "${last.kind}"${hours} found a part of the disk that does not work. Have it replaced.`),
            describeDisk(disk),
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

const judgeRaid = judgeFrom('hardware_raid', 'health.arrays', (arrays, evidence) => {
  if (arrays.length === 0) return null;
  return evidence.found(
    arrays.flatMap((array): ObservedItem[] => {
      const { name, level, expected_members: expected, working_members: working, failed, work, mismatches } = array;
      const isIncomplete = expected !== null && working !== null && working < expected;
      const title = showText(`${name}${level ? ` (${level})` : ''}`);
      const problem = !array.is_running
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
                  array.is_running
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
  );
});

const judgeScrubs = judgeFrom('hardware_scrubs', 'health.scrubs', (scrubs, evidence, { hardware, now }) => {
  if (scrubs.length === 0) return null;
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
            showText(`Start one on the machine: sudo ${type === 'zfs' ? 'zpool scrub' : 'btrfs scrub start'} ${name}`),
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
