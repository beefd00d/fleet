import { degradedPool, isPoolFaulted, onlinePool, type TrueNasData, type TrueNasDisk } from '../../../shared';
import { makeId, mostItems, showText, type Judge, type Observation, type ObservedItem } from '../observation';

/** The others are of a spare disk: it waits, or stands in for one that is a finding itself. */
const readyStatuses: readonly string[] = [onlinePool, 'AVAIL', 'INUSE'];
const criticalLevels: readonly string[] = ['CRITICAL', 'ALERT', 'EMERGENCY'];
/** Those about a disk that fails count at any level but these. TrueNAS calls some of them only a warning. */
const calmLevels: readonly string[] = ['INFO', 'NOTICE'];
const isAboutFailingDisk = ({ kind, level }: { kind: string; level: string }) =>
  /^smart/i.test(kind) && !calmLevels.includes(level);
/** What another check here says too. One fault is one finding. Pulse has other names for some. */
const poolAlerts: readonly string[] = ['VolumeStatus', 'BootPoolStatus'];
const replicationAlerts: readonly string[] = ['ReplicationFailed', 'Replication'];
const failedStates: readonly string[] = ['ERROR'];
const finishedState = 'FINISHED';
const describeFailedReplication = (name: string) => showText(`The replication ${name} failed`);

type Found = Omit<ObservedItem, 'expected'>;

/** Without an answer nothing is known, and what was open stays open. Null for a machine that is no TrueNAS system. */
const judgeWith =
  (
    part: 'pools' | 'disks' | 'replications' | 'alerts',
    find: (data: TrueNasData) => Found[],
    more: (data: TrueNasData) => Partial<Observation> = () => ({}),
  ): Judge =>
  ({ trueNas }): Observation | null => {
    if (!trueNas) return null;
    const { data, problem } = trueNas;
    if (problem || !data || data[part] === null) {
      const reason = problem ?? data?.notRead.join('. ');
      return { items: [], problem: reason || 'TrueNAS has not been read yet', notChecked: null };
    }
    const items = find(data).slice(0, mostItems);
    return {
      items: items.map((item) => ({ ...item, expected: null })),
      problem: null,
      notChecked: null,
      ...more(data),
    };
  };

const poolId = (name: string) => makeId('pool', name);

/** The status is the value, so that a pool that gets worse is a new finding, and a repair that runs is not. */
export const judgeTrueNasPools = judgeWith(
  'pools',
  ({ pools }) =>
    (pools ?? [])
      .filter(({ status, isHealthy }) => status !== onlinePool || !isHealthy)
      .map(({ name, status, detail, isBoot }) => ({
        id: poolId(name),
        value: showText(
          status === onlinePool ? `The pool ${name} works, but is not healthy` : `The pool ${name} is ${status}`,
        ),
        // The spec asks for a warning when a disk is lost, and for the strongest style when the pool is.
        severity: isPoolFaulted({ status }) ? 'critical' : 'warning',
        meaning: [
          detail ?? 'ZFS does not give a reason',
          status === degradedPool
            ? 'It still works, but its data can be lost if another disk fails. Replace the disk in TrueNAS'
            : `Check ${isBoot ? 'System > Boot' : 'Storage'} in TrueNAS`,
        ].join('. '),
      })),
  // The one that TrueNAS itself is on comes in an answer of its own.
  ({ pools, notRead }) =>
    pools?.some(({ isBoot }) => isBoot)
      ? // A pool that is lost can be missing in the list too.
        { cannotTell: ({ id }) => !pools.some(({ name }) => id === poolId(name)) }
      : { problem: notRead.join('. ') || 'The pool of TrueNAS itself is missing' },
);

/** By its serial number, because the name can be that of another disk after a restart. */
const describeDisk = ({ name, serial }: TrueNasDisk) => (serial ? `with the serial number ${serial}` : name);

const diskId = ({ name, serial }: TrueNasDisk) => makeId('disk', serial ?? name);

/** A disk in no pool has no state. For one in a pool it is missing when the pool itself does not say how its disks are. */
const isStateUnknown = ({ status, errorCount, pool }: TrueNasDisk) =>
  status === null ? pool !== null : readyStatuses.includes(status) && errorCount === null;

export const judgeTrueNasDisks = judgeWith(
  'disks',
  ({ disks }) =>
    (disks ?? []).flatMap((disk): Found[] => {
      const { name, status, errorCount, pool } = disk;
      if (status === null) return [];
      const isReady = readyStatuses.includes(status);
      if (isReady && !errorCount) return [];
      return [
        {
          id: diskId(disk),
          value: showText(`The disk ${describeDisk(disk)} ${isReady ? 'had errors' : `is ${status}`}`),
          severity: 'warning',
          meaning:
            `TrueNAS calls it ${name} now. It is in the pool ${pool ?? 'of an unknown name'}, with ${errorCount ?? 'an unknown number of'} errors. ` +
            'Check its cable, and replace the disk in TrueNAS if the errors come back',
        },
      ];
    }),
  ({ disks }) => ({
    cannotTell: ({ id }) => (disks ?? []).some((disk) => id === diskId(disk) && isStateUnknown(disk)),
  }),
);

export const judgeTrueNasReplication = judgeWith(
  'replications',
  ({ replications }) =>
    (replications ?? [])
      .filter(({ isEnabled, state }) => isEnabled && state !== null && failedStates.includes(state))
      .map(({ id, name, problem }) => ({
        id: makeId('replication', id),
        value: describeFailedReplication(name),
        severity: 'warning',
        meaning: `${problem ?? 'TrueNAS does not give a reason'}. The copy is older than it should be`,
      })),
  // One that failed and runs again has not succeeded yet.
  ({ replications }) => ({
    cannotTell: ({ value }) =>
      (replications ?? []).some(
        ({ name, isEnabled, state }) =>
          isEnabled && state !== finishedState && value === describeFailedReplication(name),
      ),
  }),
);

export const judgeTrueNasAlerts = judgeWith('alerts', ({ alerts, pools, replications }) => {
  // One about a replication that nobody listed would be lost, because Pulse gives only the newest runs.
  const isTold = ({ kind, text }: { kind: string; text: string }) =>
    // A pool that is lost can be missing in the list, and then only the alert is left.
    (poolAlerts.includes(kind) &&
      (pools ?? []).some(({ name, isBoot }) => text.includes(name) || (isBoot && /boot/i.test(kind)))) ||
    (replicationAlerts.includes(kind) && (replications ?? []).some(({ name }) => text.includes(`"${name}"`)));
  return (alerts ?? [])
    .filter((alert) => (criticalLevels.includes(alert.level) || isAboutFailingDisk(alert)) && !isTold(alert))
    .map(({ id, text }) => ({
      id: makeId('alert', id),
      value: showText(text),
      severity: 'warning',
      meaning: 'This is an alert from TrueNAS. It is cleared here when it is cleared or dismissed there',
    }));
});

/** Only while Fleet has a key of its own. */
export const judgeTrueNasAccess: Judge = ({ trueNas }) => {
  if (!trueNas?.own) return null;
  const { data, problem } = trueNas.own;
  // The key was entered just now, and nobody has tried it yet.
  if (!data && !problem) return null;
  const found = (id: string, value: string, meaning: string): Observation => ({
    items: [{ id: makeId('access', id), value, expected: null, severity: 'warning', meaning }],
    problem: null,
    notChecked: null,
  });
  if (problem?.kind === 'key' || problem?.kind === 'certificate') {
    return found(problem.kind, problem.text, 'Fleet cannot see the pools and disks until you fix this');
  }
  if (problem) return { items: [], problem: problem.text, notChecked: null };
  if (data?.canChange) {
    return found(
      'rights',
      'The API key may do more than look',
      'Anyone who gets the key could change or delete your data. Use the key of a user with only the Readonly Admin role',
    );
  }
  const isKnown = data?.canChange !== null;
  return {
    items: [],
    problem: isKnown ? null : 'Fleet could not read the permissions of the API key',
    notChecked: null,
  };
};
