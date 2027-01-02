import type { Audit, AuditValue } from '../../shared';
import { valueOf } from './hardwareSnapshot';

export type SelfTestKind = 'short' | 'long';
export type HealthDisk = AuditValue<'health.disks'>[number];

/** Only these go into a command. A machine that was taken over decides what its disks are called. */
const devicePath = /^\/dev\/[a-z0-9]+(\/[0-9]+)?$/;
const deviceType = /^(megaraid|areca|cciss|3ware|aacraid|sssraid|hpt),[\d,/]{1,20}$/;
const mostDisks = 100;

/** The disks that can test themselves. One that sleeps is not woken, and one that is failing is not put under more load. */
export const listTestableDisks = (disks: readonly HealthDisk[]) =>
  disks
    .filter(
      ({ device, device_type: type, health }) =>
        health?.self_test.can_test &&
        health.passed !== false &&
        devicePath.test(device) &&
        (type === null || deviceType.test(type)),
    )
    .slice(0, mostDisks);

/** The disks to test one after the other, or why none of them must be tested now. */
export function planSelfTest(audit: Audit): { disks: HealthDisk[] } | { skipped: string } {
  const all = valueOf(audit, 'health.disks');
  const arrays = valueOf(audit, 'health.arrays');
  const scrubs = valueOf(audit, 'health.scrubs');
  if (!all || !arrays || !scrubs) return { skipped: 'The machine does not report the state of its disks and arrays' };
  const disks = listTestableDisks(all);
  if (disks.length === 0) return { skipped: 'No disk in this machine can run a self-test now' };
  if (all.some(({ health }) => health?.self_test.is_running)) return { skipped: 'A self-test is already running' };
  const isPoolAtWork = scrubs.some(({ state }) => state === 'running' || state === 'rebuilding');
  if (isPoolAtWork || arrays.some(({ work }) => work !== null)) {
    return { skipped: 'An array or a pool is being rebuilt or checked, and a test would slow that down' };
  }
  return { disks };
}

export const describeTestCommand = ({ device, device_type: type }: HealthDisk, kind: SelfTestKind) =>
  `sudo smartctl -t ${kind} ${type ? `-d ${type} ` : ''}${device}`;
