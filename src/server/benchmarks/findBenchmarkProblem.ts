import { and, eq, gt, lte } from 'drizzle-orm';
import {
  findSetupExclusion,
  formatGigabytes,
  isServer,
  leastAllowanceLeft,
  limitInBytes,
  type BenchmarkPlace,
} from '../../shared';
import { describeFindings, listOpenFindings } from '../checks/openFindings';
import type { Reader } from '../database/connection';
import { machine, trafficPeriod } from '../database/schema';
import { readMainRoleCode } from '../machines/mainRole';
import { countTraffic, toTerabytes } from '../machines/traffic';
import { alwaysSkippedReasons } from '../schedules/alwaysSkipped';
import { canLogInAlone, type AccessSettings } from '../ssh/access';
import { findScheduleProblem, readBenchmarkChoice, readBenchmarkSettings } from './benchmarkSettings';

type Machine = typeof machine.$inferSelect;

/** Findings with which two minutes of full load on the disks could do harm, or would measure nothing useful. */
const diskChecks: readonly string[] = ['hardware_disks', 'hardware_raid', 'hardware_read_only'];

/** Why Fleet never measures this machine as it is now, or null. Asked again when the job begins. */
export function findBenchmarkProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return 'This machine no longer exists';
  if (target.isCentral) return alwaysSkippedReasons.benchmark.fleetHost;
  const exclusion = findSetupExclusion(target.kind, readMainRoleCode(database, machineId));
  if (exclusion) return exclusion;
  if (!isServer(target.kind)) return 'Benchmarks run only on servers';
  if (target.lifecycle === 'retired') return 'This machine is retired';
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (target.manageLevel !== 'manage') return alwaysSkippedReasons.benchmark.monitored;
  if (!canLogInAlone(database, machineId, settings.FLEET_ADMIN_USER)) {
    return 'Fleet has no working login on this machine. Run its setup again from the Jobs tab';
  }
  return null;
}

/** Why the disks of the machine must not be loaded now, or null. */
export function findDiskProblem(database: Reader, machineId: string): string | null {
  const open = listOpenFindings(database, machineId).filter(({ key }) => diskChecks.includes(key));
  return open.length > 0 ? `There is a problem with the disks. Open: ${describeFindings(open)}` : null;
}

export const isOnSchedule = (database: Reader, machineId: string): boolean =>
  findScheduleProblemOf(database, machineId) === null;

/** Why no benchmark starts on a schedule here, or null. */
export const findScheduleProblemOf = (database: Reader, machineId: string): string | null =>
  findScheduleProblem(readBenchmarkChoice(database, machineId), readMainRoleCode(database, machineId));

/** Null when Fleet does not know it. The part of the allowance, from 0 to 1. */
function readUsedShare(database: Reader, target: Machine, now: Date): number | null {
  if (!target.trafficAllowanceTb) return null;
  const period = database
    .select()
    .from(trafficPeriod)
    .where(
      and(
        eq(trafficPeriod.machineId, target.id),
        lte(trafficPeriod.periodStart, now),
        gt(trafficPeriod.periodEnd, now),
      ),
    )
    .get();
  return period ? toTerabytes(countTraffic(period, target.trafficCounting)) / target.trafficAllowanceTb : null;
}

export type NetworkPlan =
  | { isOn: true; limitBytes: number; places: BenchmarkPlace[] }
  | { isOn: false; reason: string; /** The owner can turn it on for this machine. */ isOwnersChoice: boolean };

/** Whether a run measures the network of this machine, and how much it may use. */
export function planNetwork(database: Reader, target: Machine, now = new Date()): NetworkPlan {
  const { network: choice } = readBenchmarkChoice(database, target.id);
  const settings = readBenchmarkSettings(database);
  const off = (reason: string, isOwnersChoice = true): NetworkPlan => ({ isOn: false, reason, isOwnersChoice });
  if (choice === false) return off('You turned off the network test for this machine');
  const usedShare = readUsedShare(database, target, now);
  if (usedShare !== null && 1 - usedShare < leastAllowanceLeft) {
    return off(`Less than ${leastAllowanceLeft * 100}% of the traffic for this billing period is left`, false);
  }
  if (choice === undefined) {
    if (target.hosting === 'home') return off('The network test is off at home until you turn it on');
    if (!target.trafficUnmetered && !target.trafficAllowanceTb) {
      return off('Fleet does not know the traffic allowance of this machine, so the network test is off');
    }
    if (!target.trafficUnmetered && usedShare === null) {
      return off('Fleet does not know how much of the traffic has been used, so the network test is off');
    }
  }
  return { isOn: true, limitBytes: limitInBytes(settings, target.trafficAllowanceTb), places: settings.places };
}

export const describeLimit = ({ limitBytes }: { limitBytes: number }) =>
  `The network test uses at most ${formatGigabytes(limitBytes)}, inbound and outbound together`;
