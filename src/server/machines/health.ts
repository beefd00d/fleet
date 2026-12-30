import type { HealthStatus, MachineLifecycle } from '../../shared';

export type ShownStatus = HealthStatus | Exclude<MachineLifecycle, 'active'>;

export interface MachineStatus {
  status: ShownStatus;
  reasons: string[];
}

const lifecycleReasons: Record<Exclude<MachineLifecycle, 'active'>, string> = {
  unassigned: 'Paid for, but not in use yet',
  awaiting_ip: 'Fleet needs its address to continue',
  draft: 'Added, but not set up yet',
  bootstrapping: 'Its setup is running',
  failed: 'Its setup stopped with an error',
  retired: 'No longer in use',
};

/**
 * Nothing reports the state of a machine yet, so an active one is always `unknown`. The other states come with the
 * monitoring. A machine that is not active shows its lifecycle, because calling it healthy would be a guess.
 */
export const describeStatus = (lifecycle: MachineLifecycle): MachineStatus =>
  lifecycle === 'active'
    ? { status: 'unknown', reasons: ['No monitoring is connected yet'] }
    : { status: lifecycle, reasons: [lifecycleReasons[lifecycle]] };
