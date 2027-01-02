import type { MachineTaskKey } from '../../shared';
import { findScheduleProblem, readBenchmarkChoices } from '../benchmarks/benchmarkSettings';
import type { Reader } from '../database/connection';
import type { listCheckedMachines } from '../machines/checkedMachines';

/** The tasks give these reasons too, so a card says the same before the first run as after it. */
export const alwaysSkippedReasons = {
  benchmark: {
    fleetHost: 'This is the Fleet host, and a benchmark would slow down Fleet itself',
    monitored: 'Fleet only monitors this machine and runs no tests on it',
  },
  diskTest: {
    fleetHost: 'Fleet changes nothing on the Fleet host. The commands are on its Hardware tab',
    monitored: 'Fleet only monitors this machine, and a test puts load on its disks',
  },
  steal: { fleetHost: 'Fleet never measures the Fleet host' },
} as const;

/**
 * Why a task does nothing on a machine, whenever it is due, or null. Only what follows from the kind of machine and the owner's choices:
 * what can pass by itself, such as a login that does not work, is the result of a run. Reads the choices once for all machines.
 */
export function readAlwaysSkipped(database: Reader) {
  const choices = readBenchmarkChoices(database);
  return (
    taskKey: MachineTaskKey,
    { id, isCentral, manageLevel, roleCode }: ReturnType<typeof listCheckedMachines>[number],
  ): string | null => {
    const { benchmark, diskTest, steal } = alwaysSkippedReasons;
    switch (taskKey) {
      case 'benchmark':
        if (isCentral) return benchmark.fleetHost;
        if (manageLevel !== 'manage') return benchmark.monitored;
        return findScheduleProblem(choices[id], roleCode);
      case 'disk_test_short':
      case 'disk_test_long':
        if (isCentral) return diskTest.fleetHost;
        return manageLevel === 'manage' ? null : diskTest.monitored;
      case 'steal_read':
        return isCentral ? steal.fleetHost : null;
      default:
        return null;
    }
  };
}
